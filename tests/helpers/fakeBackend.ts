import { vi } from 'vitest';
import { ReceiptRoom } from '../../worker/live/receiptRoom.ts';
import type { WorkerEnv } from '../../worker/env.ts';
import { verifyAtiRequest } from '../../worker/ati/signature.ts';
import { FakeStorage } from './fakeRoom.ts';

/**
 * A pretend Supabase (PostgREST + auth admin) and a pretend ATIMATH for the link tests. `fetch` is replaced by a
 * router over in-memory tables; rooms are real ReceiptRoom objects on fake storage.
 */

type Row = Record<string, unknown>;

export const SUPABASE = 'https://test.supabase.co';
export const ATIMATH_ENDPOINT = 'https://loondnftpwyqaqtndkfc.supabase.co/functions/v1/mini-classroom';
export const LINK_SECRET = 'test-secret-do-not-use-0123456789abcdef';

export interface AtimathCall {
  action: string;
  body: Row;
  headers: Record<string, string>;
  signed: boolean;
  /** The fetch `redirect` option the Worker used (workerd accepts only "follow" and "manual"). */
  redirect: string | undefined;
}

export interface FakeBackend {
  env: WorkerEnv;
  tables: { receipts: Row[]; ati_links: Row[]; teacher_ati_settings: Row[]; receipt_solutions: Row[]; cases: Row[] };
  users: Map<string, Row>;
  /** Who a `Bearer` token resolves to (`/auth/v1/user`). Unset = signed out. */
  sessionUser?: Row;
  atimath: {
    calls: AtimathCall[];
    /** Set to answer a call differently; return undefined to fall through to the default answer. */
    respond?: (call: AtimathCall) => { status: number; body: unknown } | undefined;
    /** Milliseconds ATIMATH takes to answer a call (a slow server). The caller's time limit still applies. */
    delayMs?: (call: AtimathCall) => number;
    consentVersion: string;
  };
  rooms: Map<string, { room: ReceiptRoom; storage: FakeStorage }>;
  /** Other requests the code made, for assertions. */
  requests: Array<{ method: string; url: string }>;
}

/** Waits like a slow server, and fails the way fetch does when the caller gives up first. */
function slowAnswer(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const giveUp = () => reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    if (signal?.aborted) return giveUp();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        giveUp();
      },
      { once: true },
    );
  });
}

function matches(row: Row, params: URLSearchParams): boolean {
  const field = (col: string) => col.split(/->>?/).reduce<unknown>((value, key) =>
    value && typeof value === 'object' ? (value as Row)[key] : undefined, row);
  for (const [col, cond] of params) {
    if (['select', 'order', 'limit', 'on_conflict', 'or'].includes(col)) continue;
    const dot = cond.indexOf('.');
    const op = cond.slice(0, dot);
    const want = cond.slice(dot + 1);
    const have = field(col);
    if (cond === 'is.null' && have != null) return false;
    if (cond === 'not.is.null' && have == null) return false;
    const text = have === null || have === undefined ? 'null' : String(have);
    if (op === 'in' && !want.replace(/^\(|\)$/g, '').split(',').includes(text)) return false;
    if (op === 'eq' && text !== want) return false;
    if (op === 'neq' && text === want) return false;
    if (op === 'gt' && !(text > want)) return false;
    if (op === 'lt' && !(text < want)) return false;
  }
  return true;
}

const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

export function makeBackend(envExtra: Record<string, unknown> = {}): FakeBackend {
  const rooms = new Map<string, { room: ReceiptRoom; storage: FakeStorage }>();
  const env = {
    SUPABASE_URL: SUPABASE,
    SUPABASE_ANON_KEY: 'anon',
    SUPABASE_SERVICE_ROLE_KEY: 'svc',
    KEY_ENCRYPTION_SECRET: 'unit-test-key-encryption-secret',
    ATI_LINK_ENABLED: '1',
    ATI_BAEUM_LINK_SECRET: LINK_SECRET,
    ...envExtra,
  } as unknown as WorkerEnv;
  const be: FakeBackend = {
    env,
    tables: { receipts: [], ati_links: [], teacher_ati_settings: [], receipt_solutions: [], cases: [] },
    users: new Map(),
    atimath: { calls: [], consentVersion: '2026-12-10' },
    rooms,
    requests: [],
  };
  (env as unknown as { RECEIPT_ROOM: unknown }).RECEIPT_ROOM = {
    idFromName: (name: string) => name,
    get: (name: string) => ({
      fetch: (url: string, init: RequestInit) => {
        let entry = rooms.get(name);
        if (!entry) {
          const storage = new FakeStorage();
          const state = { storage, acceptWebSocket: () => undefined, getWebSockets: () => [] };
          entry = { room: new ReceiptRoom(state as unknown as DurableObjectState, env), storage };
          rooms.set(name, entry);
        }
        return entry.room.fetch(new Request(url, init));
      },
    }),
  };

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = (init?.method || 'GET').toUpperCase();
    const bodyText = typeof init?.body === 'string' ? init.body : '';

    if (url.href.startsWith(ATIMATH_ENDPOINT)) {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => (headers[k.toLowerCase()] = v));
      const body = JSON.parse(bodyText) as Row;
      const call: AtimathCall = {
        action: String(body.action),
        body,
        headers,
        redirect: init?.redirect,
        signed: await verifyAtiRequest(LINK_SECRET, {
          direction: 'baeum>atimath',
          target: `POST ${String(body.action)}`,
          body: bodyText,
          timestampHeader: headers['x-ati-link-timestamp'] ?? null,
          signatureHeader: headers['x-ati-link-signature'] ?? null,
        }),
      };
      be.atimath.calls.push(call);
      const wait = be.atimath.delayMs?.(call) ?? 0;
      if (wait > 0) await slowAnswer(wait, init?.signal);
      if (!call.signed) return reply({ error: { code: 'BAEUM_AUTH', message: 'unauthorized' } }, 401);
      const custom = be.atimath.respond?.(call);
      if (custom) return reply(custom.body, custom.status);
      if (call.action === 'baeumLinkStatus') {
        const teacher = body.teacher as { mode: string };
        return reply({
          data: {
            linked: true,
            teacher: { displayName: '김교사' },
            consent: { required: teacher.mode === 'google', version: be.atimath.consentVersion, text: '수업이 자동으로 열립니다. 보호자 동의를 확인했어요.' },
          },
        });
      }
      if (call.action === 'baeumLinkUpsert') {
        const link = body.link as { id: string; slides: Array<{ noteKey: string }> };
        const runId = `run-${link.id.slice(0, 8)}`;
        const slides: Row = {};
        link.slides.forEach((s, i) => {
          slides[s.noteKey] = { screenId: `screen-${i}`, index: i, created: true, dashboardUrl: `https://atimath.app/mini/runs/${runId}/dashboard?view=student&screen=screen-${i}&student=part-1` };
        });
        return reply({
          data: { linkId: link.id, runId, activityId: 'act-1', participantId: 'part-1', entryUrl: `https://atimath.app/mini/baeum/${runId}`, dashboardUrl: `https://atimath.app/mini/runs/${runId}/dashboard`, slides },
        });
      }
      if (call.action === 'baeumLinkClose') return reply({ data: { closed: true } });
      return reply({ error: { code: 'BAEUM_BAD_REQUEST', message: 'unknown action' } }, 400);
    }

    be.requests.push({ method, url: url.href });
    if (!url.href.startsWith(SUPABASE)) return reply({ error: 'unexpected host' }, 500);

    const authUser = /^\/auth\/v1\/admin\/users\/([^/]+)$/.exec(url.pathname);
    if (authUser) {
      const user = be.users.get(decodeURIComponent(authUser[1]));
      return user ? reply(user) : reply({ msg: 'not found' }, 404);
    }
    if (url.pathname === '/auth/v1/user') return be.sessionUser ? reply(be.sessionUser) : reply({ msg: 'invalid token' }, 401);
    if (url.pathname === '/rest/v1/rpc/next_teacher_receipt_serial') return reply('T-0001');

    const table = /^\/rest\/v1\/([a-z_]+)$/.exec(url.pathname)?.[1] as keyof FakeBackend['tables'] | undefined;
    const rows = table ? be.tables[table] : undefined;
    if (!rows) return reply([], 200);
    if (method === 'GET') {
      let out = rows.filter((r) => matches(r, url.searchParams));
      const order = url.searchParams.get('order');
      if (order) {
        const [col, dir] = order.split('.');
        out = [...out].sort((a, b) => String(a[col]).localeCompare(String(b[col])) * (dir === 'desc' ? -1 : 1));
      }
      const limit = Number(url.searchParams.get('limit') || out.length);
      return reply(out.slice(0, limit).map((r) => structuredClone(r)));
    }
    if (method === 'POST') {
      const incoming = JSON.parse(bodyText) as Row | Row[];
      const list = Array.isArray(incoming) ? incoming : [incoming];
      const conflict = url.searchParams.get('on_conflict');
      const saved: Row[] = [];
      for (const item of list) {
        if (table === 'ati_links') {
          const clash = rows.some(
            (r) => r.status !== 'closed' && ((item.case_id && r.case_id === item.case_id) || (item.receipt_id && r.receipt_id === item.receipt_id)),
          );
          if (clash) return reply({ code: '23505' }, 409);
          saved.push({ status: 'pending', slides: {}, am_run_id: null, am_participant_id: null, entry_url: null, dashboard_url: null, last_error: null, ...item });
          rows.push(saved.at(-1)!);
          continue;
        }
        const keys = conflict ? conflict.split(',') : [];
        const existing = keys.length ? rows.find((r) => keys.every((k) => r[k] === item[k])) : undefined;
        if (existing) Object.assign(existing, item);
        else if (table === 'receipts') {
          // What the database fills in for a new receipt.
          rows.push({ id: crypto.randomUUID(), created_at: new Date().toISOString(), student_checks: {}, ati_enabled: false, ...item });
        } else rows.push({ ...item });
        saved.push(existing ?? rows.at(-1)!);
      }
      return reply(saved.map((r) => structuredClone(r)), 201);
    }
    if (method === 'PATCH') {
      const patch = JSON.parse(bodyText) as Row;
      const hit = rows.filter((r) => matches(r, url.searchParams));
      for (const r of hit) Object.assign(r, patch);
      return reply(hit.map((r) => structuredClone(r)));
    }
    if (method === 'DELETE') {
      const keep = rows.filter((r) => !matches(r, url.searchParams));
      rows.length = 0;
      rows.push(...keep);
      return reply(null, 204);
    }
    return reply([], 200);
  });
  return be;
}

/** A signed-in teacher with a Google identity (ATIMATH can find them by e-mail). */
export function addGoogleTeacher(be: FakeBackend, id: string, email: string): void {
  be.users.set(id, { id, email, email_confirmed_at: '2026-12-01T00:00:00Z', identities: [{ provider: 'google', identity_data: { email, email_verified: true } }] });
}

/** A teacher who only ever used a magic link: no Google identity. */
export function addMagicLinkTeacher(be: FakeBackend, id: string, email: string): void {
  be.users.set(id, { id, email, email_confirmed_at: '2026-12-01T00:00:00Z', identities: [{ provider: 'email', identity_data: { email } }] });
}
