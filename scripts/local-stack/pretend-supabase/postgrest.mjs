import { TABLES, columnFault } from './schema.mjs';

/**
 * The part of PostgREST this app speaks, over in-memory tables: filters (eq, neq, gt, gte, lt, lte, like, ilike,
 * in, is, not.*, and/or trees), select lists with one level of embedding, order, limit/offset, insert, upsert
 * (`on_conflict` + `Prefer: resolution=…`), update, delete, `return=representation|minimal`, single-object
 * answers, and the errors the app reacts to (23505 unique, 23503 foreign key, 23502/23514 bad row, 42501 row level
 * security, PGRST116 single row, PGRST204/42703 unknown column, PGRST205 unknown table).
 *
 * Roles: `service` sees everything; `user` is a signed-in teacher under the row level security in schema.mjs;
 * `anon` has no policy at all.
 */

export class PgError extends Error {
  constructor(status, code, message, details = null, hint = null) {
    super(message);
    this.status = status;
    this.body = { code, details, hint, message };
  }
}

const RESERVED = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns', 'and', 'or']);
const OPS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'in', 'is']);

/** Postgres prints timestamptz like 2026-12-11T01:02:03.45+00:00 (no trailing zeros in the fraction). */
export function pgTimestamp(value) {
  const iso = new Date(value).toISOString(); // 2026-12-11T01:02:03.450Z
  const frac = iso.slice(20, 23).replace(/0+$/, '');
  return `${iso.slice(0, 19)}${frac ? `.${frac}` : ''}+00:00`;
}

/** Splits `a,b(c,d),"e,f"` at top-level commas. */
function splitTop(text) {
  const out = [];
  let depth = 0;
  let quoted = false;
  let cur = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '\\' && i + 1 < text.length) {
        cur += ch + text[i + 1];
        i += 1;
        continue;
      }
      if (ch === '"') quoted = false;
      cur += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    if (ch === '(' || ch === '{') depth += 1;
    if (ch === ')' || ch === '}') depth -= 1;
    if (ch === ',' && depth === 0) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur !== '' || out.length) out.push(cur);
  return out;
}

const unquote = (s) => (s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1).replace(/\\(.)/g, '$1') : s);

function requireColumn(table, name) {
  if (!Object.hasOwn(TABLES[table].columns, name)) {
    throw new PgError(400, '42703', `column ${table}.${name} does not exist`);
  }
  return TABLES[table].columns[name];
}

/* ------------------------------------------------------------------ select list */

function parseSelect(table, text) {
  if (text === undefined || text === null || text.trim() === '') return [{ kind: 'star' }];
  return splitTop(text).map((raw) => {
    const part = raw.trim();
    const embed = /^(?:([A-Za-z_][\w]*):)?([A-Za-z_][\w]*)(!inner)?\((.*)\)$/s.exec(part);
    if (embed) {
      const rel = TABLES[table].embeds?.[embed[2]];
      if (!rel) {
        throw new PgError(400, 'PGRST200', `Could not find a relationship between '${table}' and '${embed[2]}' in the schema cache`);
      }
      return { kind: 'embed', key: embed[1] || embed[2], rel, inner: Boolean(embed[3]), select: parseSelect(rel.table, embed[4]) };
    }
    if (part === '*') return { kind: 'star' };
    const col = /^(?:([A-Za-z_][\w]*):)?([A-Za-z_][\w]*)(?:::[a-z0-9_ ]+)?$/i.exec(part);
    if (!col) throw new PgError(400, 'PGRST100', `"failed to parse select parameter (${part})" (the local stack does not read this select syntax)`);
    requireColumn(table, col[2]);
    return { kind: 'col', key: col[1] || col[2], name: col[2] };
  });
}

function project(db, ctx, table, row, select) {
  const out = {};
  for (const item of select) {
    if (item.kind === 'star') Object.assign(out, row);
    else if (item.kind === 'col') out[item.key] = row[item.name];
    else {
      const children = visibleRows(db, ctx, item.rel.table).filter((child) => child[item.rel.remote] === row[item.rel.local]);
      out[item.key] = children.map((child) => project(db, ctx, item.rel.table, child, item.select));
    }
  }
  return structuredClone(out);
}

/* ------------------------------------------------------------------ filters */

function compare(type, have, want) {
  if (type === 'int') return Number(have) - Number(want);
  if (type === 'ts') return Date.parse(have) - Date.parse(want);
  if (type === 'bool') return Number(have) - Number(want === 'true' || want === 't');
  const a = typeof have === 'string' ? have : JSON.stringify(have);
  return a < want ? -1 : a > want ? 1 : 0;
}

function likeRegex(pattern, flags) {
  const body = [...pattern].map((ch) => (ch === '*' || ch === '%' ? '.*' : ch === '_' ? '.' : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
  return new RegExp(`^${body}$`, flags);
}

/** One condition `col`, `op.value` → row predicate with SQL null logic (a comparison with NULL is never true). */
function condition(table, column, expr) {
  const [base, ...path] = column.split(/->>?/);
  const def = requireColumn(table, base);
  const valueAt = (row) => path.reduce((value, field) => value?.[field], row[base]);
  let rest = expr;
  let negate = false;
  if (rest.startsWith('not.')) {
    negate = true;
    rest = rest.slice(4);
  }
  const dot = rest.indexOf('.');
  const op = dot < 0 ? rest : rest.slice(0, dot);
  const want = dot < 0 ? '' : rest.slice(dot + 1);
  if (!OPS.has(op)) {
    throw new PgError(400, 'PGRST100', `"failed to parse filter (${expr})" (the local stack does not know the operator "${op}")`);
  }
  if (def.type === 'ts' && op !== 'is' && op !== 'in' && !Number.isFinite(Date.parse(want))) {
    throw new PgError(400, '22007', `invalid input syntax for type timestamp with time zone: "${want}"`);
  }
  let test;
  if (op === 'is') {
    if (!['null', 'true', 'false', 'unknown'].includes(want)) throw new PgError(400, 'PGRST100', `"failed to parse filter (${expr})"`);
    test = (row) => {
      const have = valueAt(row);
      if (want === 'null' || want === 'unknown') return have === null || have === undefined;
      return have === (want === 'true');
    };
    return negate ? (row) => !test(row) : test;
  }
  if (op === 'in') {
    const list = splitTop(want.replace(/^\(/, '').replace(/\)$/, '')).map((v) => unquote(v.trim()));
    test = (row) => list.some((v) => compare(def.type, valueAt(row), v) === 0);
  } else if (op === 'like' || op === 'ilike') {
    const re = likeRegex(want, op === 'ilike' ? 'i' : '');
    test = (row) => re.test(String(valueAt(row)));
  } else {
    const value = unquote(want);
    test = (row) => {
      const d = compare(def.type, valueAt(row), value);
      return op === 'eq' ? d === 0 : op === 'neq' ? d !== 0 : op === 'gt' ? d > 0 : op === 'gte' ? d >= 0 : op === 'lt' ? d < 0 : d <= 0;
    };
  }
  return (row) => {
    if (valueAt(row) === null || valueAt(row) === undefined) return false;
    return negate ? !test(row) : test(row);
  };
}

/** `(a.eq.1,and(b.gt.2,c.is.null))` → predicate. */
function logicTree(table, text, mode) {
  const inner = text.trim().replace(/^\(/, '').replace(/\)$/, '');
  const tests = splitTop(inner).map((raw) => {
    const part = raw.trim();
    const nested = /^(not\.)?(and|or)(\(.*\))$/s.exec(part);
    if (nested) {
      const sub = logicTree(table, nested[3], nested[2]);
      return nested[1] ? (row) => !sub(row) : sub;
    }
    const dot = part.indexOf('.');
    if (dot <= 0) throw new PgError(400, 'PGRST100', `"failed to parse logic tree (${text})"`);
    return condition(table, part.slice(0, dot), part.slice(dot + 1));
  });
  return mode === 'or' ? (row) => tests.some((t) => t(row)) : (row) => tests.every((t) => t(row));
}

function buildFilter(table, params) {
  const tests = [];
  for (const [key, value] of params) {
    if (key === 'and' || key === 'or') tests.push(logicTree(table, value, key));
    else if (key === 'not.and' || key === 'not.or') {
      const sub = logicTree(table, value, key.slice(4));
      tests.push((row) => !sub(row));
    } else if (!RESERVED.has(key)) tests.push(condition(table, key, value));
  }
  return (row) => tests.every((t) => t(row));
}

function sortRows(table, rows, order) {
  if (!order) return rows;
  const keys = splitTop(order).map((raw) => {
    const [name, ...mods] = raw.trim().split('.');
    const def = requireColumn(table, name);
    const desc = mods.includes('desc');
    const nullsFirst = mods.includes('nullsfirst') ? true : mods.includes('nullslast') ? false : desc;
    return { name, type: def.type, desc, nullsFirst };
  });
  return [...rows].sort((a, b) => {
    for (const k of keys) {
      const x = a[k.name];
      const y = b[k.name];
      const xn = x === null || x === undefined;
      const yn = y === null || y === undefined;
      if (xn || yn) {
        if (xn && yn) continue;
        return xn === k.nullsFirst ? -1 : 1;
      }
      const d = compare(k.type, x, typeof y === 'string' ? y : JSON.stringify(y));
      if (d !== 0) return k.desc ? -d : d;
    }
    return 0;
  });
}

/* ------------------------------------------------------------------ row level security */

function policy(table, action, ctx) {
  if (ctx.role === 'service') return 'all';
  if (ctx.role !== 'user') return 'none';
  return TABLES[table].rls?.[action] === 'own' ? 'own' : 'none';
}

function visibleRows(db, ctx, table) {
  const mode = policy(table, 'select', ctx);
  if (mode === 'all') return db.tables[table];
  if (mode === 'none') return [];
  return db.tables[table].filter((row) => row[TABLES[table].owner] === ctx.uid);
}

function refuse(table) {
  return new PgError(403, '42501', `new row violates row-level security policy for table "${table}"`);
}

/* ------------------------------------------------------------------ rows in and out */

function readBodyRows(table, body, params, missingDefault) {
  if (body === null || typeof body !== 'object') throw new PgError(400, 'PGRST102', 'Empty or invalid json');
  const list = Array.isArray(body) ? body : [body];
  if (list.some((r) => r === null || typeof r !== 'object' || Array.isArray(r))) {
    throw new PgError(400, 'PGRST102', 'All object keys must match');
  }
  const named = params.get('columns');
  const columns = named ? splitTop(named).map((n) => unquote(n.trim())) : Object.keys(list[0] ?? {});
  for (const name of columns) {
    if (!Object.hasOwn(TABLES[table].columns, name)) {
      throw new PgError(400, 'PGRST204', `Could not find the '${name}' column of '${table}' in the schema cache`);
    }
  }
  for (const row of list) {
    for (const name of Object.keys(row)) {
      if (!Object.hasOwn(TABLES[table].columns, name)) {
        throw new PgError(400, 'PGRST204', `Could not find the '${name}' column of '${table}' in the schema cache`);
      }
    }
  }
  // Like PostgREST: every row is read with the same column list. A key a row leaves out is NULL, or the column's
  // default with `Prefer: missing=default`; columns outside the list always take their default.
  const rows = list.map((row) => {
    const out = {};
    for (const name of columns) {
      if (Object.hasOwn(row, name)) out[name] = coerce(table, name, row[name]);
      else if (!missingDefault) out[name] = null;
    }
    return out;
  });
  return { rows, columns };
}

function coerce(table, name, value) {
  const type = TABLES[table].columns[name].type;
  if (value === null || value === undefined) return null;
  if (type === 'int' && typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value);
  if (type === 'bool' && (value === 'true' || value === 'false')) return value === 'true';
  if (type === 'ts' && typeof value === 'string' && Number.isFinite(Date.parse(value))) return pgTimestamp(value);
  if (type === 'json') return structuredClone(value);
  return value;
}

function withDefaults(table, row) {
  const out = {};
  for (const [name, def] of Object.entries(TABLES[table].columns)) {
    if (Object.hasOwn(row, name)) out[name] = row[name];
    else if (Object.hasOwn(def, 'def')) out[name] = coerce(table, name, typeof def.def === 'function' ? def.def() : def.def);
    else out[name] = null;
  }
  return out;
}

function checkRow(db, table, row, self) {
  const spec = TABLES[table];
  for (const name of Object.keys(spec.columns)) {
    const fault = columnFault(table, name, row[name]);
    if (fault) throw new PgError(400, fault.code, fault.message);
  }
  const broken = spec.rowCheck?.(row);
  if (broken) throw new PgError(400, '23514', `new row for relation "${table}" violates check constraint "${broken}"`);

  const fk = (constraint) => new PgError(409, '23503', `insert or update on table "${table}" violates foreign key constraint "${constraint}"`);
  if (spec.userFk && row[spec.userFk] !== null && !db.users.has(row[spec.userFk])) throw fk(`${table}_${spec.userFk}_fkey`);
  if (spec.caseFk && row.case_id !== null) {
    const owned = db.tables.cases.some((cs) => cs.id === row.case_id && cs.teacher_id === row.teacher_id);
    if (!owned) throw fk(`${table}_case_teacher_fkey`);
  }
  for (const ref of spec.fks ?? []) {
    if (row[ref.column] !== null && !db.tables[ref.table].some((r) => r[ref.remote] === row[ref.column])) throw fk(ref.name);
  }

  const others = db.tables[table].filter((r) => r !== self);
  const clash = (cols) => others.some((r) => cols.every((col) => r[col] === row[col] && row[col] !== null));
  const dup = (name) => new PgError(409, '23505', `duplicate key value violates unique constraint "${name}"`);
  if (clash(spec.pk)) throw dup(`${table}_pkey`);
  for (const cols of spec.unique ?? []) if (clash(cols)) throw dup(`${table}_${cols.join('_')}_key`);
  for (const idx of spec.partialUnique ?? []) {
    if (idx.when(row) && others.some((r) => idx.when(r) && r[idx.column] === row[idx.column])) throw dup(idx.name);
  }
}

function touch(table, row) {
  if (TABLES[table].touch) row.updated_at = pgTimestamp(Date.now());
}

function answer(db, ctx, table, rows, params, headers, okStatus) {
  const prefer = String(headers.prefer || '');
  if (!/return=representation/.test(prefer)) return { status: okStatus === 200 ? 204 : okStatus, body: null };
  const select = parseSelect(table, params.get('select'));
  const shown = rows.map((row) => project(db, ctx, table, row, select));
  return single(shown, headers, okStatus);
}

function single(rows, headers, status) {
  if (!String(headers.accept || '').includes('application/vnd.pgrst.object+json')) return { status, body: rows };
  if (rows.length !== 1) {
    throw new PgError(406, 'PGRST116', 'JSON object requested, multiple (or no) rows returned', `The result contains ${rows.length} rows`);
  }
  return { status, body: rows[0] };
}

/* ------------------------------------------------------------------ the four verbs */

function requireTable(table) {
  if (!Object.hasOwn(TABLES, table)) {
    throw new PgError(404, 'PGRST205', `Could not find the table 'public.${table}' in the schema cache`);
  }
}

export function restSelect(db, ctx, table, params, headers) {
  requireTable(table);
  const select = parseSelect(table, params.get('select'));
  let rows = visibleRows(db, ctx, table).filter(buildFilter(table, params));
  rows = sortRows(table, rows, params.get('order'));
  const offset = Math.max(0, Number(params.get('offset') || 0) || 0);
  const limit = params.has('limit') ? Math.max(0, Number(params.get('limit')) || 0) : rows.length;
  const page = rows.slice(offset, offset + limit).map((row) => project(db, ctx, table, row, select));
  const result = single(page, headers, 200);
  return { ...result, headers: { 'Content-Range': page.length ? `${offset}-${offset + page.length - 1}/*` : '*/*' } };
}

export function restInsert(db, ctx, table, params, headers, body) {
  requireTable(table);
  const spec = TABLES[table];
  const prefer = String(headers.prefer || '');
  const { rows, columns } = readBodyRows(table, body, params, /missing=default/.test(prefer));
  const mode = policy(table, 'insert', ctx);
  if (mode === 'none') throw refuse(table);
  const resolution = /resolution=merge-duplicates/.test(prefer) ? 'merge' : /resolution=ignore-duplicates/.test(prefer) ? 'ignore' : null;
  const conflictCols = params.get('on_conflict') ? splitTop(params.get('on_conflict')).map((n) => n.trim()) : spec.pk;
  for (const name of conflictCols) requireColumn(table, name);
  if (resolution) {
    const sets = [spec.pk, ...(spec.unique ?? [])];
    const known = sets.some((set) => set.length === conflictCols.length && set.every((col) => conflictCols.includes(col)));
    if (!known) throw new PgError(400, '42P10', 'there is no unique or exclusion constraint matching the ON CONFLICT specification');
  }

  // All rows or none, like one INSERT statement: work on a copy of the table and swap it in at the end.
  const before = db.tables[table];
  const working = [...before];
  db.tables[table] = working;
  const saved = [];
  try {
    for (const incoming of rows) {
      const fresh = withDefaults(table, incoming);
      if (mode === 'own' && fresh[spec.owner] !== ctx.uid) throw refuse(table);
      // Postgres checks the proposed row's own columns before it looks for a conflict.
      for (const name of Object.keys(spec.columns)) {
        const fault = columnFault(table, name, fresh[name]);
        if (fault) throw new PgError(400, fault.code, fault.message);
      }
      const existing = resolution ? working.find((r) => conflictCols.every((col) => r[col] === fresh[col] && fresh[col] !== null)) : undefined;
      if (existing) {
        if (resolution === 'ignore') continue;
        if (policy(table, 'update', ctx) === 'none' || (mode === 'own' && existing[spec.owner] !== ctx.uid)) throw refuse(table);
        const merged = { ...existing };
        for (const name of columns) merged[name] = fresh[name];
        touch(table, merged);
        checkRow(db, table, merged, existing);
        working[working.indexOf(existing)] = merged;
        saved.push(merged);
        continue;
      }
      checkRow(db, table, fresh, null);
      working.push(fresh);
      saved.push(fresh);
    }
  } catch (err) {
    db.tables[table] = before;
    throw err;
  }
  return answer(db, ctx, table, saved, params, headers, 201);
}

export function restUpdate(db, ctx, table, params, headers, body) {
  requireTable(table);
  const spec = TABLES[table];
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new PgError(400, 'PGRST102', 'Empty or invalid json');
  const patch = {};
  for (const [name, value] of Object.entries(body)) {
    if (!Object.hasOwn(spec.columns, name)) {
      throw new PgError(400, 'PGRST204', `Could not find the '${name}' column of '${table}' in the schema cache`);
    }
    patch[name] = coerce(table, name, value);
  }
  const mode = policy(table, 'update', ctx);
  if (ctx.role !== 'service') {
    const allowed = spec.rls?.updateColumns;
    if (mode === 'none' || (allowed && Object.keys(patch).some((name) => !allowed.includes(name)))) {
      throw new PgError(403, '42501', `permission denied for table ${table}`);
    }
  }
  const match = buildFilter(table, params);
  const before = db.tables[table];
  const working = [...before];
  db.tables[table] = working;
  const changed = [];
  try {
    for (const row of before) {
      if (!match(row) || (mode === 'own' && row[spec.owner] !== ctx.uid)) continue;
      const next = { ...row, ...patch };
      if (mode === 'own' && next[spec.owner] !== ctx.uid) throw refuse(table);
      touch(table, next);
      checkRow(db, table, next, row);
      working[working.indexOf(row)] = next;
      changed.push(next);
    }
  } catch (err) {
    db.tables[table] = before;
    throw err;
  }
  return answer(db, ctx, table, changed, params, headers, 200);
}

/** What deleting a row drags along: the schema's ON DELETE actions and its two delete triggers. */
function afterDelete(db, table, row) {
  if (table === 'cases') {
    const now = pgTimestamp(Date.now());
    // trg_cases_on_delete: photos expire now, shared receipts stop sharing.
    for (const p of db.tables.case_photos) {
      if (p.case_id === row.id && p.deleted_at === null && Date.parse(p.expires_at) > Date.now()) p.expires_at = now;
    }
    for (const r of db.tables.receipts) if (r.case_id === row.id) r.share_enabled = false;
    db.tables.case_followups = db.tables.case_followups.filter((f) => f.case_id !== row.id);
    for (const name of ['case_photos', 'reconstructed_items', 'receipts', 'ati_links']) {
      for (const r of db.tables[name]) if (r.case_id === row.id) r.case_id = null;
    }
  }
  if (table === 'receipts') {
    db.tables.receipt_solutions = db.tables.receipt_solutions.filter((s) => s.receipt_id !== row.id);
    for (const link of db.tables.ati_links) if (link.receipt_id === row.id) link.receipt_id = null;
  }
  if (table === 'case_photos' && row.deleted_at === null && !db.tables.photo_purge_queue.some((q) => q.storage_path === row.storage_path)) {
    db.tables.photo_purge_queue.push(withDefaults('photo_purge_queue', { storage_path: row.storage_path }));
  }
}

export function restDelete(db, ctx, table, params, headers) {
  requireTable(table);
  const spec = TABLES[table];
  const mode = policy(table, 'delete', ctx);
  const match = buildFilter(table, params);
  const gone = mode === 'none' ? [] : db.tables[table].filter((row) => match(row) && (mode === 'all' || row[spec.owner] === ctx.uid));
  db.tables[table] = db.tables[table].filter((row) => !gone.includes(row));
  for (const row of gone) afterDelete(db, table, row);
  return answer(db, ctx, table, gone, params, headers, 200);
}

/** Direct access for seeding and for tests: one insert by the service role per row (defaults and checks apply). */
export function insertRows(db, table, rows) {
  return rows.map(
    (row) => restInsert(db, { role: 'service' }, table, new URLSearchParams(), { prefer: 'return=representation' }, row).body[0],
  );
}

export function emptyTables() {
  return Object.fromEntries(Object.keys(TABLES).map((name) => [name, []]));
}
