import { readFileSync } from 'node:fs';
import { document, tick, window } from './dom.ts';
import { vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';

/**
 * The whole teacher app in a small browser, signed in, in front of a pretend Supabase and Worker. The auth library is
 * the real one, with the browser's own storage. `respond` answers a request before the defaults do.
 */

export const TEACHER = 'aaaaaaaa-1111-4111-8111-111111111111';
export const SUPABASE_URL = 'https://teacher-app.supabase.co';
const SESSION_KEY = 'sb-teacher-app-auth-token';

type Respond = (req: { method: string; url: string; path: string; body: unknown }) => Response | Promise<Response> | undefined;

export interface TeacherApp {
  host: HTMLElement;
  /** Every request, as `METHOD path?query`. */
  requests: string[];
  toasts: string[];
  respond: Respond;
  /** The teacher's `cases` rows. */
  cases: Array<Record<string, unknown>>;
  signedInOnThisDevice: () => boolean;
  button: (label: RegExp, within?: ParentNode) => HTMLElement;
  press: (label: RegExp) => Promise<void>;
  until: (cond: () => boolean, ms?: number) => Promise<void>;
  unmount: () => void;
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

function session() {
  const exp = Math.floor(Date.now() / 1000) + 3_600;
  return {
    access_token: `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: TEACHER, exp })}.x`,
    refresh_token: 'refresh',
    expires_at: exp,
    expires_in: 3_600,
    token_type: 'bearer',
    user: { id: TEACHER, email: 'teacher@example.com', app_metadata: {}, user_metadata: {}, aud: 'authenticated', created_at: '' },
  };
}

const AI_STATUS = {
  mode: 'server',
  userRole: 'teacher',
  tier1Claude: { configured: true, available: true, model: 'm' },
  tier2Vertex: { configured: true, available: true, model: 'm', thinkingLevel: 'HIGH', fallbackModel: 'm' },
  tier3PersonalKey: { anthropicSaved: false, anthropicMask: null, geminiSaved: false, geminiMask: null },
  teacherDailyUsed: 0,
  teacherDailyLimit: 0,
  activeTier: 1,
  photoRetentionDays: 14,
};

export async function mountTeacherApp(
  /** `device`: what this browser kept in localStorage from an earlier visit. */
  init: { respond?: Respond; cases?: Array<Record<string, unknown>>; device?: Record<string, string> } = {},
): Promise<TeacherApp> {
  // Read when src/lib/supabase.ts is first loaded, so the app is imported after this.
  vi.stubEnv('VITE_SUPABASE_URL', SUPABASE_URL);
  vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon');
  vi.resetModules();
  Object.assign(window.location, { href: 'https://baeum.test/', origin: 'https://baeum.test', pathname: '/', search: '', hash: '' });
  Object.defineProperty(globalThis, 'location', { value: window.location, configurable: true, writable: true });
  window.localStorage.clear();
  for (const [k, v] of Object.entries(init.device ?? {})) window.localStorage.setItem(k, v);
  window.localStorage.setItem(SESSION_KEY, JSON.stringify(session()));

  let root: Root | null = null;
  const host = document.createElement('div');
  const app: TeacherApp = {
    host,
    requests: [],
    toasts: [],
    respond: init.respond ?? (() => undefined),
    cases: init.cases ?? [],
    signedInOnThisDevice: () => window.localStorage.getItem(SESSION_KEY) !== null,
    button: (label, within = document) => {
      const hit = [...within.querySelectorAll('button')].find((b) => label.test(b.getAttribute('aria-label') ?? '') || label.test(b.textContent ?? ''));
      if (!hit) throw new Error(`no button ${label}`);
      return hit as HTMLElement;
    },
    press: async (label) => {
      const el = app.button(label);
      flushSync(() => el.dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }) as Event));
      await tick(5);
    },
    until: async (cond, ms = 4_000) => {
      const end = Date.now() + ms;
      while (!cond() && Date.now() < end) {
        const toast = document.querySelector('.toast')?.textContent;
        if (toast && app.toasts.at(-1) !== toast) app.toasts.push(toast);
        await tick(5);
      }
      const toast = document.querySelector('.toast')?.textContent;
      if (toast && app.toasts.at(-1) !== toast) app.toasts.push(toast);
    },
    unmount: () => {
      flushSync(() => root?.unmount());
      host.remove();
    },
  };

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, i) => {
    const url = new URL(String(input instanceof Request ? input.url : input), 'https://baeum.test');
    const method = (i?.method ?? 'GET').toUpperCase();
    const body = typeof i?.body === 'string' ? (JSON.parse(i.body) as unknown) : undefined;
    app.requests.push(`${method} ${url.pathname}${url.search}`);
    const own = await app.respond({ method, url: url.href, path: url.pathname, body });
    if (own) return own;
    if (url.pathname.startsWith('/data/')) return new Response(readFileSync(`public${url.pathname}`, 'utf8'));
    if (url.pathname === '/auth/v1/logout') return new Response(null, { status: 204 });
    if (url.pathname === '/api/ai/status') return Response.json(AI_STATUS);
    if (url.pathname === '/api/ai/jobs') return Response.json({ jobs: [] });
    if (url.pathname === '/api/receipts/submissions') return Response.json({ items: [] });
    if (url.pathname === '/rest/v1/cases') {
      const cond = url.searchParams.get('id') ?? '';
      const id = cond.startsWith('eq.') ? cond.slice(3) : undefined;
      const among = cond.startsWith('in.') ? cond.slice(4, -1).split(',') : null;
      const single = new Headers(i?.headers).get('Accept')?.includes('pgrst.object') === true;
      const now = new Date().toISOString();
      // As the database writes it; the app's own times end in `Z`, so the two are never the same text.
      const touched = now.replace('Z', '+00:00');
      if (method === 'GET') {
        const rows = app.cases
          .filter((r) => (!id || r.id === id) && (!among || among.includes(String(r.id))) && (url.searchParams.get('archived') !== 'eq.false' || !r.archived))
          .slice(0, Number(url.searchParams.get('limit') ?? 1_000));
        return single ? (rows[0] ? Response.json(rows[0]) : Response.json({ code: 'PGRST116' }, { status: 406 })) : Response.json(rows);
      }
      if (method === 'DELETE') {
        app.cases = app.cases.filter((r) => r.id !== id);
        return new Response(null, { status: 204 });
      }
      const row = body as Record<string, unknown>;
      let kept = app.cases.find((r) => r.id === (id ?? row.id));
      if (kept) Object.assign(kept, row, { updated_at: touched });
      else if (method === 'POST') app.cases.push((kept = { created_at: now, case_followups: [], ...row, updated_at: touched }));
      if (!kept) return single ? Response.json({ code: 'PGRST116' }, { status: 406 }) : Response.json([]);
      return Response.json(single ? kept : [kept]);
    }
    return Response.json({});
  });

  const { App } = await import('../../src/App.tsx');
  document.body.appendChild(host);
  root = createRoot(host, { onUncaughtError: (err) => console.error('teacher app crashed:', err) });
  flushSync(() => root!.render(<App />));
  await app.until(() => /teacher@example\.com/.test(host.innerHTML));
  return app;
}
