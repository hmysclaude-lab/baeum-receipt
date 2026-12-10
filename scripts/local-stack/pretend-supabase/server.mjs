import { createServer } from 'node:http';
import { AuthError, createAuth } from './auth.mjs';
import { PgError, emptyTables, insertRows, restDelete, restInsert, restSelect, restUpdate } from './postgrest.mjs';
import { callRpc } from './rpc.mjs';

/**
 * A pretend Supabase project on 127.0.0.1: Auth (`/auth/v1`), PostgREST (`/rest/v1`) and Storage objects
 * (`/storage/v1/object`), all in memory. It is what the local Worker and the local client build are pointed at
 * in place of the real project, so a browser can sign in, issue receipts and use the live pads with no
 * production contact.
 *
 * Every request is written to `requests` (method, path, who, status; never a header or a body). A request with
 * an API key that is not one of this server's two dummy keys is refused and counted in `refused`; a request for
 * something this server does not reproduce is answered with the real service's "not found" shape and counted in
 * `unhandled`, so a gap shows up instead of passing silently; a request that names a column the production
 * tables do not have is answered as PostgREST would and counted in `unknownColumns` (it needs a migration).
 */

const LOCAL_ORIGIN_RE = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const PHOTO_BUCKET = 'student-work-photos';

export const DUMMY_KEYS = Object.freeze({
  anon: 'local-stack-anon-key-not-a-real-key',
  service: 'local-stack-service-role-key-not-a-real-key',
});

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('body too large'), { tooLarge: true }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

export function createPretendSupabase({ port, host = '127.0.0.1', keys = DUMMY_KEYS } = {}) {
  if (!Number.isInteger(port)) throw new Error('createPretendSupabase: port is required');
  const url = `http://${host}:${port}`;
  const auth = createAuth({ issuer: `${url}/auth/v1` });
  const db = { tables: emptyTables(), users: auth.users };
  /** `${bucket}/${path}` → { bytes, contentType } */
  const objects = new Map();
  /** How the account chooser names each user (teacher, master, …). */
  const userLabels = new Map();
  const requests = [];
  const unhandled = [];
  const refused = [];
  const unknownColumns = [];
  const crashes = [];
  let counter = 0;

  function identify(headers) {
    const apikey = String(headers.apikey || '');
    const bearer = /^Bearer\s+(.+)$/i.exec(String(headers.authorization || ''))?.[1]?.trim() || '';
    if (apikey !== keys.anon && apikey !== keys.service) return { role: 'refused', why: apikey ? 'an API key this server did not issue' : 'no API key' };
    if (!bearer) return { role: apikey === keys.service ? 'service' : 'anon' };
    if (bearer === keys.service) return { role: 'service' };
    if (bearer === keys.anon) return { role: 'anon' };
    const found = auth.resolveAccessToken(bearer);
    if (found.user) return { role: 'user', uid: found.user.id, token: bearer };
    return { role: 'badjwt', why: found.reason, token: bearer };
  }

  /** workerd names the calling Worker in `cf-worker`; a browser has a browser's user agent; the rest are scripts. */
  function callerOf(headers) {
    if (headers['cf-worker']) return 'worker';
    if (/Mozilla\//.test(String(headers['user-agent'] || ''))) return 'browser';
    return 'script';
  }

  /* ---------------------------------------------------------------- auth */

  function sessionUser(who) {
    if (who.role === 'user') return structuredClone(auth.users.get(who.uid));
    if (who.role === 'badjwt' && who.why === 'expired') throw new AuthError(403, 'bad_jwt', 'invalid JWT: unable to parse or verify signature, token has invalid claims: token is expired');
    throw new AuthError(403, 'bad_jwt', 'invalid JWT: unable to parse or verify signature, token is malformed or was not issued here');
  }

  function chooserPage(flowId) {
    const items = [...auth.users.values()]
      .map((u) => {
        const label = userLabels.get(u.id);
        return `<li><a href="/auth/v1/authorize/choose?flow=${encodeURIComponent(flowId)}&amp;user=${encodeURIComponent(u.id)}">${escapeHtml(u.email)}</a>${label ? ` <span>${escapeHtml(label)}</span>` : ''}</li>`;
      })
      .join('\n');
    return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>연습용 로그인 · 배움잇다 로컬 스택</title>
<style>
  body { font: 16px/1.6 system-ui, sans-serif; max-width: 34rem; margin: 3rem auto; padding: 0 1rem; color: #191f28; }
  h1 { font-size: 1.25rem; }
  ul { padding: 0; list-style: none; }
  li { margin: .5rem 0; }
  a { display: inline-block; padding: .6rem .9rem; border: 1px solid #c9ced6; border-radius: .5rem; color: #1d56b8; text-decoration: none; }
  span { color: #6b7684; margin-left: .5rem; }
</style>
</head>
<body>
<h1>연습용 로그인</h1>
<p>이 화면은 Google이 아닙니다. 이 컴퓨터 안에서만 도는 로컬 스택의 연습용 계정 목록입니다. 로그인할 계정을 고르세요.</p>
<ul>
${items}
</ul>
</body>
</html>`;
  }

  async function handleAuth(req, path, query, who, bodyJson) {
    if (path === '/auth/v1/user' && req.method === 'GET') return { status: 200, body: sessionUser(who) };

    if (path === '/auth/v1/token' && req.method === 'POST') {
      const grant = query.get('grant_type');
      if (grant === 'refresh_token') return { status: 200, body: auth.refresh(bodyJson?.refresh_token) };
      if (grant === 'pkce') return { status: 200, body: auth.exchangeCode({ authCode: bodyJson?.auth_code, codeVerifier: bodyJson?.code_verifier }) };
      throw new AuthError(400, 'unsupported_grant_type', `The local stack signs in through the practice account chooser only (grant_type=${grant}).`);
    }

    if (path === '/auth/v1/logout' && req.method === 'POST') {
      if (who.role === 'user') auth.signOut(who.token, query.get('scope') || 'global');
      return { status: 204, body: null };
    }

    if (path === '/auth/v1/authorize' && req.method === 'GET') {
      const redirectTo = query.get('redirect_to') || '';
      let origin = '';
      try {
        origin = new URL(redirectTo).origin;
      } catch {
        // handled below
      }
      if (!LOCAL_ORIGIN_RE.test(origin)) throw new AuthError(400, 'validation_failed', 'redirect_to must be a page on this computer (http://127.0.0.1 or http://localhost).');
      if (!query.get('code_challenge')) throw new AuthError(400, 'validation_failed', 'The local stack signs in with the PKCE flow only.');
      const flowId = auth.startFlow({ redirectTo, challenge: query.get('code_challenge'), method: query.get('code_challenge_method') || 's256' });
      return { status: 200, html: chooserPage(flowId) };
    }

    if (path === '/auth/v1/authorize/choose' && req.method === 'GET') {
      return { status: 302, redirect: auth.finishFlow(query.get('flow'), query.get('user')) };
    }

    if (path === '/auth/v1/settings' && req.method === 'GET') {
      return { status: 200, body: { external: { google: true, email: false }, disable_signup: false, mailer_autoconfirm: false } };
    }

    if (['/auth/v1/otp', '/auth/v1/magiclink', '/auth/v1/signup', '/auth/v1/recover', '/auth/v1/verify'].includes(path)) {
      // No mail leaves this machine: sign in with 「Google 로그인」, which opens the practice account chooser.
      throw new AuthError(422, 'email_provider_disabled', '로컬 스택은 메일을 보내지 않습니다. 「Google 로그인」으로 연습용 계정을 고르세요.');
    }

    const admin = /^\/auth\/v1\/admin\/users(?:\/([^/]+))?$/.exec(path);
    if (admin) {
      if (who.role !== 'service') throw new AuthError(403, 'not_admin', 'User not allowed');
      const id = admin[1] ? decodeURIComponent(admin[1]) : null;
      if (!id && req.method === 'GET') {
        const page = Math.max(1, Number(query.get('page')) || 1);
        const perPage = Math.max(1, Math.min(1000, Number(query.get('per_page')) || 50));
        const all = [...auth.users.values()];
        return {
          status: 200,
          body: { users: structuredClone(all.slice((page - 1) * perPage, page * perPage)), aud: 'authenticated' },
          headers: { 'x-total-count': String(all.length) },
        };
      }
      if (id && req.method === 'GET') {
        const user = auth.users.get(id);
        if (!user) throw new AuthError(404, 'user_not_found', 'User not found');
        return { status: 200, body: structuredClone(user) };
      }
      if (id && req.method === 'PUT') return { status: 200, body: auth.adminUpdate(id, bodyJson) };
    }
    return null;
  }

  /* ---------------------------------------------------------------- storage */

  function handleStorage(req, path, who, bodyBytes, headers) {
    const m = /^\/storage\/v1\/object\/([^/]+)\/(.+)$/.exec(path);
    if (!m) return null;
    const bucket = decodeURIComponent(m[1]);
    const key = `${bucket}/${decodeURIComponent(m[2])}`;
    const fail = (status, error, message) => ({ status, body: { statusCode: String(status), error, message } });
    // The app's photos are written, read and deleted by the Worker's service role only.
    if (who.role !== 'service') return fail(403, 'Unauthorized', 'new row violates row-level security policy');
    if (bucket !== PHOTO_BUCKET) return fail(404, 'Bucket not found', 'Bucket not found');
    if (req.method === 'POST' || req.method === 'PUT') {
      const upsert = req.method === 'PUT' || String(headers['x-upsert'] || '') === 'true';
      if (objects.has(key) && !upsert) return fail(409, 'Duplicate', 'The resource already exists');
      objects.set(key, { bytes: bodyBytes, contentType: String(headers['content-type'] || 'application/octet-stream') });
      return { status: 200, body: { Key: key, Id: crypto.randomUUID() } };
    }
    if (req.method === 'GET') {
      const object = objects.get(key);
      if (!object) return fail(404, 'not_found', 'Object not found');
      return { status: 200, bytes: object.bytes, headers: { 'Content-Type': object.contentType, 'Cache-Control': 'no-cache' } };
    }
    if (req.method === 'DELETE') {
      if (!objects.delete(key)) return fail(404, 'not_found', 'Object not found');
      return { status: 200, body: { message: 'Successfully deleted' } };
    }
    return null;
  }

  /* ---------------------------------------------------------------- rest */

  function handleRest(req, path, query, who, bodyJson, headers) {
    if (who.role === 'badjwt') {
      throw who.why === 'expired' ? new PgError(401, 'PGRST303', 'JWT expired') : new PgError(401, 'PGRST301', 'JWSError JWSInvalidSignature');
    }
    const ctx = { role: who.role, uid: who.uid };
    const rpc = /^\/rest\/v1\/rpc\/([A-Za-z_][\w]*)$/.exec(path);
    if (rpc) {
      if (req.method !== 'POST' && req.method !== 'GET') return null;
      return { status: 200, body: callRpc(db, ctx, rpc[1], req.method === 'GET' ? Object.fromEntries(query) : bodyJson) };
    }
    const table = /^\/rest\/v1\/([A-Za-z_][\w]*)$/.exec(path)?.[1];
    if (!table) return null;
    if (req.method === 'GET' || req.method === 'HEAD') return restSelect(db, ctx, table, query, headers);
    if (req.method === 'POST') return restInsert(db, ctx, table, query, headers, bodyJson);
    if (req.method === 'PATCH') return restUpdate(db, ctx, table, query, headers, bodyJson);
    if (req.method === 'DELETE') return restDelete(db, ctx, table, query, headers);
    return null;
  }

  /* ---------------------------------------------------------------- http */

  const GAP_CODES = new Set(['PGRST100', 'PGRST200', 'PGRST202', 'PGRST205']);

  async function handle(req) {
    const full = new URL(req.url, url);
    const path = full.pathname;
    const query = full.searchParams;
    const headers = req.headers;
    const origin = String(headers.origin || '');
    const cors = LOCAL_ORIGIN_RE.test(origin)
      ? {
          'Access-Control-Allow-Origin': origin,
          Vary: 'Origin',
          'Access-Control-Expose-Headers': 'Content-Range, X-Total-Count',
        }
      : {};

    if (req.method === 'OPTIONS') {
      return {
        log: null,
        status: 204,
        headers: {
          ...cors,
          'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': String(headers['access-control-request-headers'] || 'authorization, apikey, content-type, prefer, x-client-info'),
          'Access-Control-Max-Age': '600',
        },
      };
    }

    if (path === '/__local/health') return { log: null, status: 200, body: { ok: true, service: 'pretend-supabase' }, headers: cors };
    if (path === '/__local/log') return { log: null, status: 200, body: { summary: summary(), requests, unhandled, refused, unknownColumns, crashes }, headers: cors };

    // A browser going to the account chooser carries no API key (the real /authorize does not ask for one either).
    const keyless = req.method === 'GET' && (path === '/auth/v1/authorize' || path === '/auth/v1/authorize/choose');
    const who = keyless ? { role: 'anon' } : identify(headers);
    const entry = { role: who.role, caller: callerOf(headers) };

    if (who.role === 'refused') {
      refused.push({ method: req.method, path, why: who.why, caller: entry.caller });
      return { log: entry, status: 401, body: { message: 'Invalid API key', hint: 'The local stack accepts only its own two dummy keys.' }, headers: cors };
    }

    let bodyBytes;
    try {
      bodyBytes = await readBody(req);
    } catch (err) {
      if (err?.tooLarge) return { log: entry, status: 413, body: { message: 'Payload too large' }, headers: cors };
      throw err;
    }
    let bodyJson = null;
    const isJson = String(headers['content-type'] || '').includes('json') || path.startsWith('/rest/') || path.startsWith('/auth/');
    if (bodyBytes.length && isJson) {
      try {
        bodyJson = JSON.parse(bodyBytes.toString('utf8'));
      } catch {
        return { log: entry, status: 400, body: { code: 'PGRST102', message: 'Empty or invalid json', details: null, hint: null }, headers: cors };
      }
    }

    try {
      let result = null;
      if (path.startsWith('/auth/v1/')) result = await handleAuth(req, path, query, who, bodyJson);
      else if (path.startsWith('/rest/v1/')) result = handleRest(req, path, query, who, bodyJson, headers);
      else if (path.startsWith('/storage/v1/')) result = handleStorage(req, path, who, bodyBytes, headers);
      if (!result) {
        unhandled.push({ method: req.method, path, why: 'no such route in the pretend server' });
        return { log: entry, status: 404, body: { message: `The local stack does not reproduce ${req.method} ${path}.` }, headers: cors };
      }
      return { log: entry, ...result, headers: { ...cors, ...(result.headers || {}) } };
    } catch (err) {
      if (err instanceof PgError) {
        const where = { method: req.method, path: `${path}${full.search}`.slice(0, 300), why: err.body.message };
        if (GAP_CODES.has(err.body.code)) unhandled.push(where);
        if (err.body.code === 'PGRST204' || err.body.code === '42703') unknownColumns.push(where);
        return { log: entry, status: err.status, body: err.body, headers: cors };
      }
      if (err instanceof AuthError) return { log: entry, status: err.status, body: err.body, headers: cors };
      throw err;
    }
  }

  const server = createServer((req, res) => {
    const startedPath = String(req.url || '').slice(0, 300);
    handle(req)
      .catch((err) => {
        crashes.push({ method: req.method, path: startedPath, error: String(err?.stack || err).slice(0, 2000) });
        return { log: { role: 'crash', caller: callerOf(req.headers) }, status: 500, body: { message: 'pretend supabase crashed on this request (see crashes)' } };
      })
      .then((out) => {
        if (out.log) {
          counter += 1;
          requests.push({ n: counter, at: new Date().toISOString(), method: req.method, path: startedPath, ...out.log, status: out.status });
        }
        const headers = { 'Cache-Control': 'no-store', ...(out.headers || {}) };
        if (out.redirect) {
          res.writeHead(out.status, { ...headers, Location: out.redirect });
          res.end();
        } else if (out.html !== undefined) {
          res.writeHead(out.status, { ...headers, 'Content-Type': 'text/html; charset=utf-8' });
          res.end(out.html);
        } else if (out.bytes !== undefined) {
          res.writeHead(out.status, headers);
          res.end(out.bytes);
        } else if (out.body === null || out.body === undefined || req.method === 'HEAD') {
          res.writeHead(out.status, headers);
          res.end();
        } else {
          res.writeHead(out.status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(out.body));
        }
      })
      .catch(() => {
        try {
          res.destroy();
        } catch {
          // the connection is already gone
        }
      });
  });

  function summary() {
    const count = (key) => requests.reduce((acc, r) => ({ ...acc, [r[key]]: (acc[r[key]] || 0) + 1 }), {});
    return {
      total: requests.length,
      byCaller: count('caller'),
      byRole: count('role'),
      refused: refused.length,
      unhandled: unhandled.length,
      unknownColumns: unknownColumns.length,
      crashes: crashes.length,
    };
  }

  return {
    url,
    port,
    keys,
    db,
    auth,
    objects,
    requests,
    unhandled,
    refused,
    unknownColumns,
    crashes,
    summary,
    /** Adds an Auth user. `role: 'teacher'` = approved by a master; `label` is shown in the account chooser. */
    addUser({ label, ...rest }) {
      const user = auth.addUser(rest);
      if (label) userLabels.set(user.id, label);
      return user;
    },
    /** Inserts rows as the service role would: column defaults, checks, keys and foreign keys all apply. */
    seed(table, rows) {
      return structuredClone(insertRows(db, table, Array.isArray(rows) ? rows : [rows]));
    },
    /** A copy of a table's rows (optionally filtered), for assertions. */
    rows(table, filter = () => true) {
      if (!db.tables[table]) throw new Error(`no table ${table}`);
      return structuredClone(db.tables[table].filter(filter));
    },
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
