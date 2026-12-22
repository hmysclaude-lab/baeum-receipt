import type { WorkerEnv } from '../env.ts';
import { checkRateLimit, hasSupabaseConfig, sbAdminFetch, type AuthUser } from '../auth.ts';
import { limitPublicReceipt, settlePublicReceipt } from '../publicLimits.ts';
import { jsonResponse, readBodyCapped } from '../securityHeaders.ts';
import { signLiveTicket, verifyLiveTicket } from '../live/ticket.ts';
import { liveItemsForSnapshot } from '../../src/lib/live/answerKey.ts';
import {
  LIVE_ITEM_KEYS,
  isLiveItemKey,
  type LiveItemKey,
  type LiveRoomMeta,
  type ReceiptAnswerKey,
  type ReceiptSibling,
} from '../../src/lib/live/protocol.ts';
import type { SheetItem } from '../../src/lib/sheet/types.ts';

/**
 * Live solution routes. The Worker authenticates (receipt token for students, short-lived ticket for teachers),
 * reads the receipt from Supabase, and forwards to the receipt's Durable Object with `x-live-meta`.
 *
 * Student  GET  /api/public/receipts/:token/live   (WebSocket)
 *          POST /api/public/receipts/:token/live   (HTTP fallback batch)
 * Teacher  POST /api/receipts/:id/live/ticket      → { wsUrl }
 *          GET  /api/receipts/:id/live?ticket=…    (WebSocket)
 *          GET  /api/receipts/:id/live/workspace   → state + replay log + what each pad's sheet prints
 *          GET  /api/receipts/submissions          → inbox
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_EXCHANGE_BYTES = 512 * 1024;
const MAX_ANSWER_KEY_BYTES = 8 * 1024;
const NO_STORE = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };

export interface LiveReceiptRow {
  id: string;
  teacher_id: string;
  case_id?: string | null;
  /** 'case' = notes shared by the student's receipts (0008+); 'receipt'/null = one pad set per receipt. */
  live_scope?: 'receipt' | 'case' | null;
  expires_at: string;
  share_enabled?: boolean;
  memo_enabled: boolean;
  reveal_answers: boolean;
  answer_key: ReceiptAnswerKey | null;
  snapshot: Record<string, unknown>;
}

const LIVE_ROW_SELECT = 'id,teacher_id,case_id,live_scope,expires_at,share_enabled,memo_enabled,reveal_answers,answer_key,snapshot';

/** Short stable hash (two FNV-1a 32-bit lanes) so the same reconstructed problem always maps to the same note. */
function noteHash(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x01000193 ^ 0x2f) >>> 0;
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

export function legacyVariantNoteId(item: { prompt?: unknown; choices?: unknown }): string {
  const choices = Array.isArray(item.choices) ? item.choices.map((c) => String(c?.text ?? '')) : [];
  return noteHash(JSON.stringify([String(item.prompt ?? ''), choices]));
}

export function isCaseScoped(row: Pick<LiveReceiptRow, 'case_id' | 'live_scope'>): boolean {
  return row.live_scope === 'case' && typeof row.case_id === 'string' && UUID_RE.test(row.case_id);
}

function caseRoomName(caseId: string): string {
  return `case:${caseId}`;
}

/** Durable Object name: one room per student case for case notes, else one per receipt (pre-0008 receipts). */
export function roomName(row: Pick<LiveReceiptRow, 'id' | 'case_id' | 'live_scope'>): string {
  return row.case_id && isCaseScoped(row) ? caseRoomName(row.case_id) : row.id;
}

export function buildRoomMeta(row: LiveReceiptRow): LiveRoomMeta {
  const snap = row.snapshot || {};
  const items = liveItemsForSnapshot({ problemText: snap.problemText, reconstructedItem: snap.reconstructedItem });
  let notes: LiveRoomMeta['notes'];
  if (isCaseScoped(row)) {
    // 문항당 노트 1개: the core problem is one note for S·E·F; each reconstructed problem is its own note.
    notes = {};
    if (items.includes('problem')) notes.problem = 'problem';
    if (items.includes('reconstructed')) {
      const r = (snap.reconstructedItem || {}) as { prompt?: unknown; choices?: unknown };
      const stored = snap.variantNoteId;
      const id = typeof stored === 'string' && /^[0-9a-f]{16}$/.test(stored) ? stored : legacyVariantNoteId(r);
      notes.reconstructed = `variant:${id}`;
    }
  }
  return {
    receiptId: row.id,
    teacherId: row.teacher_id,
    expiresAt: row.expires_at,
    memoEnabled: Boolean(row.memo_enabled),
    revealAnswers: Boolean(row.reveal_answers),
    items,
    answerKey: row.answer_key ?? null,
    ...(notes ? { notes, caseId: row.case_id as string } : {}),
  };
}

/**
 * Every receipt of a case that still shows its notes (case scope, shared, unexpired), as room metas. The room
 * calls this before deleting a note: receipts register when they are issued or first opened, and this read is
 * the safety net for one that never reached the room. Throws when the DB cannot be read (the caller keeps notes).
 */
export async function loadActiveCaseMetas(env: WorkerEnv, caseId: string): Promise<LiveRoomMeta[]> {
  if (!UUID_RE.test(caseId)) return [];
  const nowIso = encodeURIComponent(new Date().toISOString());
  const res = await sbAdminFetch(
    env,
    `/rest/v1/receipts?case_id=eq.${encodeURIComponent(caseId)}&live_scope=eq.case&share_enabled=eq.true&expires_at=gt.${nowIso}` +
      `&select=${LIVE_ROW_SELECT}&order=created_at.asc&limit=500`,
  );
  if (!res.ok) throw new Error(`case receipts lookup ${res.status}`);
  const rows = (await res.json()) as LiveReceiptRow[];
  if (!Array.isArray(rows)) throw new Error('case receipts lookup: bad body');
  return rows.filter(isCaseScoped).map(buildRoomMeta);
}

/** Validates the teacher-supplied answer key at issuance (shape + size); null when absent or malformed. */
export function sanitizeAnswerKey(raw: unknown): ReceiptAnswerKey | null {
  if (!raw || typeof raw !== 'object') return null;
  if (JSON.stringify(raw).length > MAX_ANSWER_KEY_BYTES) return null;
  const r = (raw as { reconstructed?: unknown }).reconstructed;
  if (!r || typeof r !== 'object') return null;
  const k = r as Record<string, unknown>;
  const kinds = new Set(['multiple-choice', 'math-input', 'text-input', 'essay']);
  if (typeof k.responseKind !== 'string' || !kinds.has(k.responseKind)) return null;
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
  const out: NonNullable<ReceiptAnswerKey['reconstructed']> = {
    responseKind: k.responseKind as NonNullable<ReceiptAnswerKey['reconstructed']>['responseKind'],
    canonical: str(k.canonical, 300),
  };
  if (typeof k.choiceId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(k.choiceId)) out.choiceId = k.choiceId;
  if (Array.isArray(k.acceptable)) out.acceptable = k.acceptable.slice(0, 10).map((a) => str(a, 300)).filter(Boolean);
  if (Array.isArray(k.choices)) {
    out.choices = k.choices
      .slice(0, 10)
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
      .map((c) => ({ id: str(c.id, 64), text: str(c.text, 300) }))
      .filter((c) => c.id);
  }
  return { reconstructed: out };
}

/** Origins allowed to open a room socket: this Worker, the public receipt domain, and local dev. */
function originAllowed(request: Request, env: WorkerEnv): boolean {
  const origin = request.headers.get('Origin');
  if (!origin) return false;
  const self = new URL(request.url);
  const allowed = new Set<string>([self.origin]);
  if (env.PUBLIC_RECEIPT_ORIGIN) {
    try {
      allowed.add(new URL(env.PUBLIC_RECEIPT_ORIGIN).origin);
    } catch {
      // ignore bad config
    }
  }
  if (allowed.has(origin)) return true;
  const local = /^(localhost|127\.0\.0\.1)$/;
  try {
    const o = new URL(origin);
    return local.test(self.hostname) && local.test(o.hostname);
  } catch {
    return false;
  }
}

/** ws(s):// URL on this Worker's own host (re.atimath.app is a Vercel rewrite that cannot carry WebSockets). */
export function liveSocketUrl(request: Request, path: string): string {
  const u = new URL(request.url);
  return `${u.protocol === 'https:' ? 'wss:' : 'ws:'}//${u.host}${path}`;
}

function roomStub(env: WorkerEnv, name: string): DurableObjectStub | null {
  if (!env.RECEIPT_ROOM) return null;
  return env.RECEIPT_ROOM.get(env.RECEIPT_ROOM.idFromName(name));
}

export async function saveVariantInCaseRoom(env: WorkerEnv, caseId: string, body: string): Promise<Response> {
  const stub = roomStub(env, caseRoomName(caseId));
  if (!stub) throw new Error('case note room unavailable');
  return stub.fetch('https://room/issue-variant', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
}

/** Sends one request to the room with the receipt facts attached. */
export async function callRoom(
  env: WorkerEnv,
  row: LiveReceiptRow,
  path: string,
  init: RequestInit & { role?: 'student' | 'teacher'; upgrade?: Request } = {},
): Promise<Response> {
  const stub = roomStub(env, roomName(row));
  if (!stub) return jsonResponse({ error: '실시간 서버가 설정되지 않았습니다.' }, 503, NO_STORE);
  const headers = new Headers(init.upgrade ? init.upgrade.headers : init.headers);
  headers.set('x-live-meta', JSON.stringify(buildRoomMeta(row)));
  if (init.role) headers.set('x-live-role', init.role);
  headers.delete('Authorization');
  headers.delete('Cookie');
  return stub.fetch(`https://room${path}`, { method: init.method || 'GET', headers, body: init.body });
}

/** Every receipt of a teacher's case, shared or not, for deleting the case. Throws when the DB cannot be read. */
export async function loadCaseReceipts(env: WorkerEnv, caseId: string, teacherId: string): Promise<LiveReceiptRow[]> {
  const res = await sbAdminFetch(
    env,
    `/rest/v1/receipts?case_id=eq.${encodeURIComponent(caseId)}&teacher_id=eq.${encodeURIComponent(teacherId)}&select=${LIVE_ROW_SELECT}&order=created_at.asc&limit=1000`,
  );
  if (!res.ok) throw new Error(`case receipts lookup ${res.status}`);
  return (await res.json()) as LiveReceiptRow[];
}

/**
 * Deletes what the student wrote on a receipt that is no longer shared: the room's notes (kept while another receipt
 * of the case shows them) and the DB copy. False when any of it may still be there.
 */
export async function purgeReceiptInk(env: WorkerEnv, row: LiveReceiptRow): Promise<boolean> {
  const done = (what: string, request: Promise<Response>) =>
    request.then(
      (res) => {
        if (!res.ok) console.error('live_purge_incomplete', what, res.status);
        return res.ok;
      },
      (err) => {
        console.error('live_purge_incomplete', what, err instanceof Error ? err.message : 'error');
        return false;
      },
    );
  // One failing does not keep the other from being deleted.
  const room = await done('room', callRoom(env, row, '/purge', { method: 'POST' }));
  const copy = await done(
    'copy',
    sbAdminFetch(env, `/rest/v1/receipt_solutions?receipt_id=eq.${encodeURIComponent(row.id)}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }),
  );
  return room && copy;
}

async function loadReceiptByToken(env: WorkerEnv, token: string): Promise<LiveReceiptRow | null> {
  const nowIso = encodeURIComponent(new Date().toISOString());
  const res = await sbAdminFetch(
    env,
    `/rest/v1/receipts?share_token=eq.${encodeURIComponent(token)}&share_enabled=eq.true&expires_at=gt.${nowIso}&select=${LIVE_ROW_SELECT}`,
  );
  if (!res.ok) throw new Error(`receipt lookup ${res.status}`);
  const rows = (await res.json().catch(() => [])) as LiveReceiptRow[];
  return rows[0] ?? null;
}

export async function loadOwnedReceipt(env: WorkerEnv, receiptId: string, teacherId: string): Promise<LiveReceiptRow | null> {
  const res = await sbAdminFetch(
    env,
    `/rest/v1/receipts?id=eq.${encodeURIComponent(receiptId)}&teacher_id=eq.${encodeURIComponent(teacherId)}&select=${LIVE_ROW_SELECT}`,
  );
  if (!res.ok) throw new Error(`receipt lookup ${res.status}`);
  const rows = (await res.json().catch(() => [])) as LiveReceiptRow[];
  return rows[0] ?? null;
}

/* ------------------------------------------------------------------ student */

export async function handlePublicLiveRoute(request: Request, env: WorkerEnv, token: string): Promise<Response> {
  if (!hasSupabaseConfig(env)) return jsonResponse({ error: '공유 영수증 서버가 연결되지 않았습니다.' }, 503, NO_STORE);
  const isSocket = request.headers.get('Upgrade') === 'websocket';

  if (isSocket) {
    if (request.method !== 'GET') return jsonResponse({ error: '허용되지 않은 메서드입니다.' }, 405, NO_STORE);
    if (!originAllowed(request, env)) return jsonResponse({ error: '허용되지 않은 출처입니다.' }, 403, NO_STORE);
  } else if (request.method !== 'POST') {
    return jsonResponse({ error: '허용되지 않은 메서드입니다.' }, 405, NO_STORE);
  }
  const limited = await limitPublicReceipt(request, isSocket ? 'socket' : 'exchange', token, NO_STORE);
  if (limited) return limited;

  let row: LiveReceiptRow | null;
  try {
    row = await loadReceiptByToken(env, token);
  } catch {
    settlePublicReceipt(request, token, 'unknown');
    return jsonResponse({ error: '영수증을 불러오지 못했습니다.' }, 503, NO_STORE);
  }
  settlePublicReceipt(request, token, row ? 'exists' : 'missing');
  if (!row) return jsonResponse({ error: '만료되었거나 비공개로 전환된 영수증입니다.' }, 404, NO_STORE);
  if (!row.memo_enabled) return jsonResponse({ error: '이 영수증은 풀이 메모장이 꺼져 있습니다.' }, 403, NO_STORE);

  if (isSocket) return callRoom(env, row, '/connect', { role: 'student', upgrade: request });

  const body = await readBodyCapped(request, MAX_EXCHANGE_BYTES);
  if (!body.ok) return jsonResponse({ error: '보낼 필기가 너무 많습니다. 잠시 후 다시 시도해 주세요.' }, 413, NO_STORE);
  const res = await callRoom(env, row, '/exchange', {
    method: 'POST',
    role: 'student',
    headers: { 'Content-Type': 'application/json' },
    body: body.text,
  });
  return new Response(res.body, { status: res.status, headers: { 'Content-Type': 'application/json', ...NO_STORE } });
}

/** Extra fields for GET /api/public/receipts/:token when the pad is on. */
export function publicLiveInfo(
  request: Request,
  token: string,
  row: Pick<LiveReceiptRow, 'memo_enabled' | 'reveal_answers' | 'snapshot'> & Partial<Pick<LiveReceiptRow, 'id' | 'case_id' | 'live_scope'>>,
): { items: LiveItemKey[]; wsUrl: string; revealAnswers: boolean; shared: boolean } | undefined {
  if (!row.memo_enabled) return undefined;
  const meta = buildRoomMeta({ ...row, id: row.id || '', teacher_id: '', expires_at: '', answer_key: null } as LiveReceiptRow);
  if (!meta.items.length) return undefined;
  return {
    items: meta.items,
    wsUrl: liveSocketUrl(request, `/api/public/receipts/${encodeURIComponent(token)}/live`),
    revealAnswers: Boolean(row.reveal_answers),
    shared: isCaseScoped(row as LiveReceiptRow),
  };
}

const STAGE_ORDER: Record<string, number> = { scan: 0, express: 1, feedback: 2, reflect: 3 };

/** Product scope: a case lists all its shared, unexpired receipts; this cap is only a safety bound (newest kept). */
const MAX_SIBLINGS = 200;

/**
 * The student's stage tabs: every receipt of the same case that is shared and unexpired, in S→E→F→R order.
 * Only tokens of the same student's own receipts are listed (1 link = 1 student). The list always contains the
 * receipt being viewed; past MAX_SIBLINGS the newest ones are kept (plus the current one if it is older).
 */
export async function loadReceiptSiblings(
  env: WorkerEnv,
  request: Request,
  current: { id: string; case_id?: string | null },
  publicOrigin: string,
): Promise<ReceiptSibling[] | undefined> {
  if (!current.case_id || !UUID_RE.test(current.case_id)) return undefined;
  const nowIso = encodeURIComponent(new Date().toISOString());
  type SiblingRow = {
    id: string;
    share_token: string;
    stage: ReceiptSibling['stage'];
    serial_no: string;
    created_at: string;
    memo_enabled: boolean;
    snapshot: Record<string, unknown>;
  };
  const shared = `case_id=eq.${encodeURIComponent(current.case_id)}&share_enabled=eq.true&expires_at=gt.${nowIso}`;
  const select = 'select=id,share_token,stage,serial_no,created_at,memo_enabled,snapshot';
  const res = await sbAdminFetch(env, `/rest/v1/receipts?${shared}&${select}&order=created_at.desc&limit=${MAX_SIBLINGS}`);
  if (!res.ok) return undefined;
  const rows = (await res.json().catch(() => [])) as SiblingRow[];
  if (!Array.isArray(rows)) return undefined;
  if (!rows.some((r) => r.id === current.id)) {
    // An older receipt of a busy case: still list itself so the student keeps a "current" tab.
    const own = await sbAdminFetch(env, `/rest/v1/receipts?id=eq.${encodeURIComponent(current.id)}&${shared}&${select}`);
    const hit = own.ok ? ((await own.json().catch(() => [])) as SiblingRow[]) : [];
    if (Array.isArray(hit) && hit[0]) rows.push(hit[0]);
  }
  if (rows.length < 2) return undefined;
  const status = new Map<string, ReceiptSibling['status']>();
  const solRes = await sbAdminFetch(
    env,
    `/rest/v1/receipt_solutions?receipt_id=in.(${rows.map((r) => r.id).join(',')})&select=receipt_id,item_key,submitted_at,last_student_at,stroke_count`,
  );
  const sols = solRes.ok ? ((await solRes.json().catch(() => [])) as Array<Record<string, unknown>>) : [];
  for (const r of rows) {
    const slots = liveItemsForSnapshot({ problemText: r.snapshot?.problemText, reconstructedItem: r.snapshot?.reconstructedItem });
    const mine = sols.filter((s) => s.receipt_id === r.id);
    const submitted = slots.length > 0 && slots.every((slot) => mine.some((s) => s.item_key === slot && s.submitted_at));
    const writing = mine.some((s) => s.last_student_at || Number(s.stroke_count) > 0);
    status.set(r.id, submitted ? 'submitted' : writing ? 'writing' : 'none');
  }
  void request;
  return rows
    .map((r) => {
      const slots = liveItemsForSnapshot({ problemText: r.snapshot?.problemText, reconstructedItem: r.snapshot?.reconstructedItem });
      return {
        token: r.share_token,
        url: `${publicOrigin.replace(/\/$/, '')}/${r.share_token}`,
        stage: r.stage,
        serialNo: r.serial_no,
        issuedAt: r.created_at,
        current: r.id === current.id,
        hasPad: Boolean(r.memo_enabled) && slots.length > 0,
        status: status.get(r.id) ?? 'none',
      };
    })
    .sort((a, b) => (STAGE_ORDER[a.stage] ?? 9) - (STAGE_ORDER[b.stage] ?? 9) || a.issuedAt.localeCompare(b.issuedAt));
}

/* ------------------------------------------------------------------ teacher */

/** WebSocket join with a ticket (no Authorization header on sockets). Routed before the teacher auth check. */
export async function handleTeacherLiveSocket(request: Request, env: WorkerEnv, receiptId: string): Promise<Response> {
  if (request.headers.get('Upgrade') !== 'websocket' || request.method !== 'GET') {
    return jsonResponse({ error: 'WebSocket 요청이 필요합니다.' }, 426, NO_STORE);
  }
  if (!originAllowed(request, env)) return jsonResponse({ error: '허용되지 않은 출처입니다.' }, 403, NO_STORE);
  const secret = env.KEY_ENCRYPTION_SECRET || '';
  if (secret.length < 16) return jsonResponse({ error: '실시간 서버가 설정되지 않았습니다.' }, 503, NO_STORE);
  const ticket = new URL(request.url).searchParams.get('ticket') || '';
  const teacherId = await verifyLiveTicket(secret, ticket, receiptId);
  if (!teacherId) return jsonResponse({ error: '입장권이 만료되었습니다. 다시 열어 주세요.' }, 401, NO_STORE);
  let row: LiveReceiptRow | null;
  try {
    row = await loadOwnedReceipt(env, receiptId, teacherId);
  } catch {
    return jsonResponse({ error: '영수증을 불러오지 못했습니다.' }, 503, NO_STORE);
  }
  if (!row || row.share_enabled === false || Date.parse(row.expires_at) <= Date.now()) {
    return jsonResponse({ error: '만료되었거나 공유가 꺼진 영수증입니다.' }, 404, NO_STORE);
  }
  return callRoom(env, row, '/connect', { role: 'teacher', upgrade: request });
}

/** Authenticated teacher sub-routes under /api/receipts. Returns null when the path is not a live route. */
export async function handleTeacherLiveRoute(
  request: Request,
  env: WorkerEnv,
  user: AuthUser,
  subpath: string,
  opts: {
    /** ATIMATH dashboard address of a receipt's pad slot, when that slot has an ATIMATH slide. */
    atiUrlFor?: (row: LiveReceiptRow, slot: LiveItemKey) => string | undefined;
    /**
     * What a receipt prints on each pad's sheet, from its whitelisted snapshot (worker/routes/receipts.ts passes
     * it, so this file does not import that one). With it the workspace answer carries `sheetItems`.
     */
    sheetItemsFor?: (row: LiveReceiptRow) => Partial<Record<LiveItemKey, SheetItem>>;
  } = {},
): Promise<Response | null> {
  if (subpath === '/submissions' && request.method === 'GET') return listSubmissions(env, user.id, opts.atiUrlFor);

  const m = /^\/([0-9a-f-]{36})\/live\/(ticket|workspace)$/i.exec(subpath);
  if (!m || !UUID_RE.test(m[1])) return null;
  const receiptId = m[1];
  let row: LiveReceiptRow | null;
  try {
    row = await loadOwnedReceipt(env, receiptId, user.id);
  } catch {
    return jsonResponse({ error: '영수증을 불러오지 못했습니다.' }, 503, NO_STORE);
  }
  if (!row) return jsonResponse({ error: '영수증을 찾을 수 없습니다.' }, 404, NO_STORE);

  if (m[2] === 'ticket' && request.method === 'POST') {
    if (!row.memo_enabled) return jsonResponse({ error: '이 영수증은 풀이 메모장이 꺼져 있습니다.' }, 403, NO_STORE);
    if (row.share_enabled === false || Date.parse(row.expires_at) <= Date.now()) {
      return jsonResponse({ error: '만료되었거나 공유가 꺼진 영수증입니다.' }, 404, NO_STORE);
    }
    const secret = env.KEY_ENCRYPTION_SECRET || '';
    if (secret.length < 16) return jsonResponse({ error: '실시간 서버가 설정되지 않았습니다.' }, 503, NO_STORE);
    if (!checkRateLimit(`live:ticket:${user.id}`, 60, 60_000)) {
      return jsonResponse({ error: '요청이 너무 많습니다.' }, 429, NO_STORE);
    }
    const { ticket, expiresAt } = await signLiveTicket(secret, { receiptId, teacherId: user.id });
    const wsUrl = liveSocketUrl(request, `/api/receipts/${receiptId}/live?ticket=${encodeURIComponent(ticket)}`);
    return jsonResponse({ wsUrl, expiresAt }, 200, NO_STORE);
  }

  if (m[2] === 'workspace' && request.method === 'GET') {
    const snap = row.snapshot || {};
    const meta = buildRoomMeta(row);
    const res = await callRoom(env, row, '/workspace');
    if (!res.ok) return jsonResponse({ error: '풀이 기록을 불러오지 못했습니다.' }, 502, NO_STORE);
    const data = (await res.json()) as { state: unknown; log: unknown };
    // Only the pads of this receipt, and every one of them, so a missing slot means "no item" to the screen.
    let sheetItems: Partial<Record<LiveItemKey, SheetItem>> | undefined;
    if (opts.sheetItemsFor) {
      sheetItems = {};
      try {
        const all = opts.sheetItemsFor(row);
        for (const slot of meta.items) if (all[slot]) sheetItems[slot] = all[slot];
      } catch (err) {
        console.error('live_sheet_items_failed', err);
      }
    }
    return jsonResponse(
      {
        receiptId,
        serialNo: String((snap as { serialNo?: unknown }).serialNo || ''),
        studentLabel: String((snap as { studentLabel?: unknown }).studentLabel || ''),
        unitLabel: String((snap as { unitLabel?: unknown }).unitLabel || ''),
        items: meta.items,
        state: data.state,
        log: data.log,
        ...(sheetItems ? { sheetItems } : {}),
      },
      200,
      NO_STORE,
    );
  }
  return jsonResponse({ error: '허용되지 않은 메서드입니다.' }, 405, NO_STORE);
}

async function listSubmissions(
  env: WorkerEnv,
  teacherId: string,
  atiUrlFor?: (row: LiveReceiptRow, slot: LiveItemKey) => string | undefined,
): Promise<Response> {
  const nowIso = encodeURIComponent(new Date().toISOString());
  const recRes = await sbAdminFetch(
    env,
    `/rest/v1/receipts?teacher_id=eq.${encodeURIComponent(teacherId)}&memo_enabled=eq.true&expires_at=gt.${nowIso}` +
      '&select=id,case_id,live_scope,serial_no,stage,student_label,unit_label,created_at,expires_at,share_enabled,memo_enabled,reveal_answers,snapshot' +
      '&order=created_at.desc&limit=200',
  );
  if (!recRes.ok) return jsonResponse({ error: '제출함을 불러오지 못했습니다.' }, 500, NO_STORE);
  const receipts = (await recRes.json().catch(() => [])) as Array<Record<string, unknown> & { id: string }>;
  const solByReceipt = new Map<string, Array<Record<string, unknown>>>();
  if (receipts.length) {
    const ids = receipts.map((r) => r.id).join(',');
    const solRes = await sbAdminFetch(
      env,
      `/rest/v1/receipt_solutions?teacher_id=eq.${encodeURIComponent(teacherId)}&receipt_id=in.(${ids})` +
        '&select=receipt_id,item_key,submitted_at,submit_count,result,teacher_verdict,last_student_at,stroke_count',
    );
    if (solRes.ok) {
      for (const s of (await solRes.json().catch(() => [])) as Array<Record<string, unknown>>) {
        const list = solByReceipt.get(String(s.receipt_id)) ?? [];
        list.push(s);
        solByReceipt.set(String(s.receipt_id), list);
      }
    }
  }
  const items = receipts.map((r) => {
    const meta = buildRoomMeta({ ...(r as unknown as LiveReceiptRow), teacher_id: teacherId, answer_key: null });
    const sols = solByReceipt.get(r.id) ?? [];
    return {
      receiptId: r.id,
      caseId: (r.case_id as string | null) ?? null,
      serialNo: String(r.serial_no || ''),
      stage: String(r.stage || ''),
      studentLabel: String(r.student_label || ''),
      unitLabel: String(r.unit_label || ''),
      createdAt: String(r.created_at || ''),
      expiresAt: String(r.expires_at || ''),
      shareEnabled: r.share_enabled !== false,
      memoEnabled: true,
      revealAnswers: Boolean(r.reveal_answers),
      shared: isCaseScoped(r as unknown as LiveReceiptRow),
      items: meta.items.map((key) => {
        const s = sols.find((x) => x.item_key === key);
        const result = (s?.result as { correct?: boolean | null } | null) ?? null;
        const atiUrl = atiUrlFor?.({ ...(r as unknown as LiveReceiptRow), teacher_id: teacherId, answer_key: null }, key);
        return {
          key,
          // 「탐구에서 보기」: this problem is also an ATIMATH slide of the student's run.
          ...(atiUrl ? { atiUrl } : {}),
          submittedAt: (s?.submitted_at as string | null) ?? null,
          submitCount: Number(s?.submit_count) || 0,
          correct: result && typeof result.correct === 'boolean' ? result.correct : null,
          teacherVerdict: s?.teacher_verdict === 'correct' || s?.teacher_verdict === 'wrong' ? s.teacher_verdict : null,
          lastStudentAt: (s?.last_student_at as string | null) ?? null,
          strokeCount: Number(s?.stroke_count) || 0,
        };
      }),
    };
  });
  const lastActivity = (x: (typeof items)[number]) =>
    Math.max(Date.parse(x.createdAt) || 0, ...x.items.map((i) => Date.parse(i.lastStudentAt || i.submittedAt || '') || 0));
  items.sort((a, b) => lastActivity(b) - lastActivity(a));
  return jsonResponse({ items }, 200, NO_STORE);
}

/* ------------------------------------------------------------------ retention */

/** Nightly: delete solution copies whose receipt expired or stopped sharing (rooms purge themselves on expiry). */
export async function purgeStaleLiveSolutions(env: WorkerEnv): Promise<number> {
  if (!hasSupabaseConfig(env)) return 0;
  const nowIso = encodeURIComponent(new Date().toISOString());
  try {
    const res = await sbAdminFetch(
      env,
      `/rest/v1/receipts?memo_enabled=eq.true&or=(expires_at.lt.${nowIso},share_enabled.eq.false)&select=id&limit=500`,
    );
    if (!res.ok) return 0;
    const rows = (await res.json().catch(() => [])) as Array<{ id: string }>;
    if (!rows.length) return 0;
    const del = await sbAdminFetch(
      env,
      `/rest/v1/receipt_solutions?receipt_id=in.(${rows.map((r) => r.id).join(',')})`,
      { method: 'DELETE', headers: { Prefer: 'return=minimal' } },
    );
    return del.ok ? rows.length : 0;
  } catch (err) {
    console.error('purge_live_solutions_failed', err);
    return 0;
  }
}

export const __test = { originAllowed, LIVE_ITEM_KEYS, isLiveItemKey };
