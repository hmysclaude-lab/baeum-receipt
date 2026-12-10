/**
 * The tables of the production database, as supabase/migrations/20261209_0001 … 20261210_0010 leave them.
 * Kept by hand: columns, defaults, NOT NULL, check constraints, keys, foreign keys, triggers and who may read or
 * write a row through a teacher's own token (row level security). A column that is not listed here is refused
 * the way PostgREST refuses it, so code that needs a migration fails here too instead of passing locally.
 */

const nowIso = () => new Date().toISOString();
const uuid = () => crypto.randomUUID();
const hex32 = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
const inDays = (days) => () => new Date(Date.now() + days * 86_400_000).toISOString();

/** Today's date in Asia/Seoul (YYYY-MM-DD), as the ledger's `budget_day` default and the receipt serial use it. */
export function seoulDate(at = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/** Column: `nullable` (default NOT NULL), `def` (value or function), `oneOf`, `check` (returns true when fine). */
const c = (type, opts = {}) => ({ type, ...opts });
const between = (lo, hi) => (v) => Number.isInteger(v) && v >= lo && v <= hi;
const atLeast = (lo) => (v) => Number.isInteger(v) && v >= lo;

/**
 * rls: what a signed-in teacher's own token may do. `own` = rows whose `owner` column is their user id.
 * Absent = nothing (row level security is on and there is no policy): reads come back empty, writes are refused.
 */
export const TABLES = {
  teacher_profiles: {
    pk: ['id'],
    owner: 'id',
    rls: { select: 'own', insert: 'own', update: 'own', delete: 'own' },
    touch: true,
    userFk: 'id',
    columns: {
      id: c('uuid'),
      email: c('text', { nullable: true }),
      display_name: c('text', { nullable: true }),
      photo_retention_days: c('int', { def: 14, check: between(7, 30) }),
      preferred_claude_model: c('text', { nullable: true, check: (v) => MODEL_RE.test(v) && !v.includes('..') }),
      receipt_serial: c('int', { def: 0 }),
      created_at: c('ts', { def: nowIso }),
      updated_at: c('ts', { def: nowIso }),
      preferred_provider: c('text', { def: 'auto', oneOf: ['auto', 'anthropic', 'gemini'] }),
      preferred_gemini_model: c('text', { nullable: true, check: (v) => MODEL_RE.test(v) && !v.includes('..') }),
      allow_fallback: c('bool', { def: true }),
      teaching_link_url: c('text', {
        def: 'https://atimath.app',
        check: (v) => v.length >= 8 && v.length <= 500 && (/^https:\/\/[^/@\s]+/.test(v) || /^http:\/\/(localhost|127\.0\.0\.1)(:[0-9]+)?(\/|$)/.test(v)),
      }),
      teaching_link_label: c('text', { def: 'ATIMATH', check: (v) => [...v].length >= 1 && [...v].length <= 32 }),
      reveal_answers_default: c('bool', { def: false }),
      personal_key_first: c('bool', { def: false }),
    },
  },

  teacher_api_keys: {
    pk: ['teacher_id', 'provider'],
    owner: 'teacher_id',
    touch: true,
    userFk: 'teacher_id',
    columns: {
      teacher_id: c('uuid'),
      provider: c('text', { oneOf: ['anthropic', 'gemini'] }),
      encrypted_key: c('text'),
      key_iv: c('text'),
      key_mask: c('text'),
      key_version: c('int', { def: 1 }),
      model_override: c('text', { nullable: true }),
      updated_at: c('ts', { def: nowIso }),
    },
  },

  cases: {
    pk: ['id'],
    owner: 'teacher_id',
    rls: { select: 'own', insert: 'own', update: 'own', delete: 'own' },
    touch: true,
    userFk: 'teacher_id',
    columns: {
      id: c('uuid', { def: uuid }),
      teacher_id: c('uuid'),
      title: c('text'),
      student_label: c('text', { def: '' }),
      school_level: c('text', { def: 'middle', oneOf: ['elementary', 'middle', 'high'] }),
      unit_id: c('text', { nullable: true }),
      standard_ids: c('text[]', { def: () => [] }),
      type_refs: c('text[]', { def: () => [] }),
      current_stage: c('text', { def: 'scan', oneOf: ['scan', 'express', 'feedback', 'reflect'] }),
      evidence_version: c('int', { def: 1 }),
      scan_state: c('json', { def: () => ({}) }),
      express_state: c('json', { def: () => ({}) }),
      feedback_state: c('json', { def: () => ({}) }),
      reflect_state: c('json', { def: () => ({}) }),
      source_confirmed: c('bool', { def: false }),
      has_unconfirmed_support: c('bool', { def: false }),
      stale_stages: c('text[]', { def: () => [] }),
      archived: c('bool', { def: false }),
      created_at: c('ts', { def: nowIso }),
      updated_at: c('ts', { def: nowIso }),
    },
    /** Embedded resources a select may ask for: `cases?select=*,case_followups(*)`. */
    embeds: { case_followups: { table: 'case_followups', local: 'id', remote: 'case_id' } },
  },

  case_followups: {
    pk: ['id'],
    owner: 'teacher_id',
    rls: { select: 'own', insert: 'own', update: 'own', delete: 'own' },
    touch: true,
    userFk: 'teacher_id',
    caseFk: { required: true },
    columns: {
      id: c('uuid', { def: uuid }),
      case_id: c('uuid'),
      teacher_id: c('uuid'),
      checkpoint: c('text', { oneOf: ['immediate', 'delayed_7d', 'custom'] }),
      due_at: c('ts'),
      completed_at: c('ts', { nullable: true }),
      prompt_text: c('text', { def: '' }),
      student_response: c('text', { def: '' }),
      support_level: c('text', { def: 'unselected', oneOf: ['unselected', 'independent', 'hint', 'worked_example', 'not_attempted'] }),
      observation_status: c('text', { def: 'pending', oneOf: ['pending', 'demonstrated', 'partial', 'needs_check', 'insufficient_evidence'] }),
      teacher_note: c('text', { def: '' }),
      created_at: c('ts', { def: nowIso }),
      updated_at: c('ts', { def: nowIso }),
    },
  },

  case_photos: {
    pk: ['id'],
    owner: 'teacher_id',
    rls: { select: 'own' },
    unique: [['storage_path']],
    userFk: 'teacher_id',
    caseFk: { required: false },
    columns: {
      id: c('uuid', { def: uuid }),
      case_id: c('uuid', { nullable: true }),
      teacher_id: c('uuid'),
      slot: c('text', { oneOf: ['scan', 'express'] }),
      storage_path: c('text'),
      mime_type: c('text', { def: 'image/jpeg', oneOf: ['image/jpeg', 'image/png', 'image/webp'] }),
      byte_size: c('int', { check: (v) => Number.isInteger(v) && v > 0 && v <= 8_388_608 }),
      retention_days: c('int', { def: 14, check: between(7, 30) }),
      expires_at: c('ts'),
      purge_attempts: c('int', { def: 0, check: atLeast(0) }),
      deleted_at: c('ts', { nullable: true }),
      created_at: c('ts', { def: nowIso }),
    },
    /** case_photos_path_shape: <teacher>/<case or "scratch">/<id>.<ext> */
    rowCheck: (row) =>
      new RegExp(`^${row.teacher_id}/([0-9a-fA-F-]{36}|scratch)/${row.id}\\.(jpg|png|webp)$`).test(String(row.storage_path))
        ? null
        : 'case_photos_path_shape',
  },

  photo_purge_queue: {
    pk: ['id'],
    unique: [['storage_path']],
    columns: {
      id: c('uuid', { def: uuid }),
      storage_path: c('text'),
      purge_attempts: c('int', { def: 0, check: atLeast(0) }),
      created_at: c('ts', { def: nowIso }),
    },
  },

  reconstructed_items: {
    pk: ['id'],
    owner: 'teacher_id',
    rls: { select: 'own', insert: 'own', update: 'own', delete: 'own' },
    userFk: 'teacher_id',
    caseFk: { required: false },
    columns: {
      id: c('uuid', { def: uuid }),
      case_id: c('uuid', { nullable: true }),
      teacher_id: c('uuid'),
      unit_id: c('text', { nullable: true }),
      standard_ids: c('text[]', { def: () => [] }),
      difficulty: c('text', { oneOf: ['same', 'similar', 'harder'] }),
      response_kind: c('text', { def: 'math-input', oneOf: ['multiple-choice', 'math-input', 'text-input', 'essay'] }),
      original_problem: c('text', { def: '' }),
      item_payload: c('json'),
      provider_tier: c('int', { def: 1 }),
      model_used: c('text', { def: '' }),
      created_at: c('ts', { def: nowIso }),
    },
  },

  receipts: {
    pk: ['id'],
    owner: 'teacher_id',
    // Created by the Worker only. A teacher's token may read, delete, and change `share_enabled` alone.
    rls: { select: 'own', update: 'own', delete: 'own', updateColumns: ['share_enabled'] },
    unique: [['share_token'], ['teacher_id', 'serial_no']],
    userFk: 'teacher_id',
    caseFk: { required: false },
    columns: {
      id: c('uuid', { def: uuid }),
      case_id: c('uuid', { nullable: true }),
      teacher_id: c('uuid'),
      share_token: c('text', { def: hex32 }),
      serial_no: c('text'),
      stage: c('text', { oneOf: ['scan', 'express', 'feedback', 'reflect'] }),
      student_label: c('text', { def: '' }),
      unit_label: c('text', { def: '' }),
      snapshot: c('json'),
      student_checks: c('json', { def: () => ({}) }),
      share_enabled: c('bool', { def: true }),
      expires_at: c('ts', { def: inDays(30) }),
      created_at: c('ts', { def: nowIso }),
      memo_enabled: c('bool', { def: false }),
      reveal_answers: c('bool', { def: false }),
      answer_key: c('json', { nullable: true }),
      live_scope: c('text', { nullable: true, oneOf: ['receipt', 'case'] }),
      ati_enabled: c('bool', { def: false }),
    },
  },

  receipt_solutions: {
    pk: ['receipt_id', 'item_key'],
    owner: 'teacher_id',
    userFk: 'teacher_id',
    fks: [{ column: 'receipt_id', table: 'receipts', remote: 'id', name: 'receipt_solutions_receipt_id_fkey' }],
    columns: {
      receipt_id: c('uuid'),
      teacher_id: c('uuid'),
      item_key: c('text', { oneOf: ['problem', 'reconstructed'] }),
      strokes: c('json', { def: () => [] }),
      pages: c('int', { def: 1, check: between(1, 20) }),
      answer: c('json', { nullable: true }),
      result: c('json', { nullable: true }),
      teacher_verdict: c('text', { nullable: true, oneOf: ['correct', 'wrong'] }),
      submitted_at: c('ts', { nullable: true }),
      submit_count: c('int', { def: 0, check: atLeast(0) }),
      stroke_count: c('int', { def: 0, check: atLeast(0) }),
      last_student_at: c('ts', { nullable: true }),
      updated_at: c('ts', { def: nowIso }),
    },
  },

  ai_usage_ledger: {
    pk: ['id'],
    owner: 'teacher_id',
    rls: { select: 'own' },
    columns: {
      id: c('uuid', { def: uuid }),
      budget_day: c('date', { def: () => seoulDate() }),
      teacher_id: c('uuid', { nullable: true }),
      feature: c('text', { oneOf: ['scan', 'express', 'feedback', 'simpler_question', 'reconstruct', 'voice_live', 'voice_transcribe'] }),
      provider_tier: c('int', { check: (v) => v === 1 || v === 2 || v === 3 }),
      provider_name: c('text', { oneOf: ['anthropic', 'vertex', 'byok_anthropic', 'byok_gemini'] }),
      model_name: c('text'),
      status: c('text', { oneOf: ['reserved', 'ok', 'exhausted', 'error'] }),
      input_tokens: c('int', { nullable: true }),
      output_tokens: c('int', { nullable: true }),
      error_code: c('text', { nullable: true }),
      created_at: c('ts', { def: nowIso }),
    },
  },

  teacher_ati_settings: {
    pk: ['teacher_id'],
    owner: 'teacher_id',
    touch: true,
    userFk: 'teacher_id',
    columns: {
      teacher_id: c('uuid'),
      enabled: c('bool', { def: false }),
      default_on: c('bool', { def: false }),
      link_key_sealed: c('text', { nullable: true }),
      link_key_mask: c('text', { nullable: true }),
      consent_version: c('text', { nullable: true }),
      consent_at: c('ts', { nullable: true }),
      account_label: c('text', { nullable: true }),
      checked_at: c('ts', { nullable: true }),
      updated_at: c('ts', { def: nowIso }),
    },
  },

  ati_links: {
    pk: ['id'],
    owner: 'teacher_id',
    touch: true,
    userFk: 'teacher_id',
    columns: {
      id: c('uuid'),
      teacher_id: c('uuid'),
      case_id: c('uuid', { nullable: true }),
      receipt_id: c('uuid', { nullable: true }),
      status: c('text', { def: 'pending', oneOf: ['pending', 'active', 'closed'] }),
      student_token_sealed: c('text'),
      am_run_id: c('text', { nullable: true }),
      am_participant_id: c('text', { nullable: true }),
      entry_url: c('text', { nullable: true }),
      dashboard_url: c('text', { nullable: true }),
      slides: c('json', { def: () => ({}) }),
      last_error: c('text', { nullable: true }),
      created_at: c('ts', { def: nowIso }),
      updated_at: c('ts', { def: nowIso }),
    },
    fks: [
      { column: 'case_id', table: 'cases', remote: 'id', name: 'ati_links_case_id_fkey' },
      { column: 'receipt_id', table: 'receipts', remote: 'id', name: 'ati_links_receipt_id_fkey' },
    ],
    /** Partial unique indexes: one open link per case and per receipt. */
    partialUnique: [
      { name: 'ati_links_open_case', column: 'case_id', when: (row) => row.case_id !== null && row.status !== 'closed' },
      { name: 'ati_links_open_receipt', column: 'receipt_id', when: (row) => row.receipt_id !== null && row.status !== 'closed' },
    ],
  },
};

/** A value's fault against its column, as the constraint Postgres would name, or null when it is fine. */
export function columnFault(table, name, value) {
  const def = TABLES[table].columns[name];
  if (value === null || value === undefined) return def.nullable ? null : { code: '23502', message: `null value in column "${name}" of relation "${table}" violates not-null constraint` };
  const bad = (what) => ({ code: '22P02', message: `invalid input syntax for type ${what}: ${JSON.stringify(value)}` });
  switch (def.type) {
    case 'uuid':
      if (typeof value !== 'string' || !UUID_RE.test(value)) return bad('uuid');
      break;
    case 'text':
      if (typeof value !== 'string') return bad('text');
      break;
    case 'int':
      if (typeof value !== 'number' || !Number.isInteger(value)) return bad('integer');
      break;
    case 'bool':
      if (typeof value !== 'boolean') return bad('boolean');
      break;
    case 'ts':
      if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return bad('timestamp with time zone');
      break;
    case 'date':
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return bad('date');
      break;
    case 'text[]':
      if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) return bad('text[]');
      break;
    default:
      break; // json: anything
  }
  const violated = (def.oneOf && !def.oneOf.includes(value)) || (def.check && !def.check(value));
  return violated ? { code: '23514', message: `new row for relation "${table}" violates check constraint "${table}_${name}_check"` } : null;
}
