import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyAccess, verifyTeacherAuth, type SupabaseUserRecord } from '../worker/auth.ts';
import { handleAccessRoute, handleAdminMembersRoute } from '../worker/routes/members.ts';
import type { WorkerEnv } from '../worker/env.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

const MASTER_ID = '3b42e3ba-f94b-48c6-b78b-22fdd6bc4b11';
const PENDING_ID = 'f36bbdb2-266f-405a-9c8c-db35666a6120';
const TEACHER_ID = '74ee8555-ac30-4f75-95de-0e5e14f28d7d';
const ALLOW_ID = 'cd01eb8f-026b-4123-af24-f59d7cf5b1a1';

const baseEnv = {
  ASSETS: {} as Fetcher,
  SUPABASE_URL: 'https://test.supabase.co',
  SUPABASE_ANON_KEY: 'anon',
  SUPABASE_SERVICE_ROLE_KEY: 'service',
  MASTER_EMAILS: 'hotdeli88@gmail.com',
  ALLOWED_TEACHER_EMAILS: 'allow@school.kr',
} as WorkerEnv;

function user(over: Partial<SupabaseUserRecord> & { id: string; email: string }): SupabaseUserRecord {
  return {
    email_confirmed_at: '2026-12-10T00:05:26Z',
    created_at: '2026-12-10T00:05:26Z',
    app_metadata: { provider: 'google', providers: ['google'] },
    user_metadata: {},
    ...over,
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function authed(path: string, init: RequestInit = {}) {
  return new Request(`https://example.com${path}`, {
    ...init,
    headers: { Authorization: 'Bearer jwt', ...(init.headers || {}) },
  });
}

describe('classifyAccess: sign-up approval rules', () => {
  it('approves a confirmed sign-up with a MASTER_EMAILS address as master, without any app_metadata role', () => {
    const d = classifyAccess(user({ id: MASTER_ID, email: 'HotDeli88@gmail.com' }), baseEnv);
    expect(d).toEqual({ state: 'approved', role: 'master', source: 'master-email' });
  });

  it('never approves the master email before the email is confirmed', () => {
    const d = classifyAccess(user({ id: MASTER_ID, email: 'hotdeli88@gmail.com', email_confirmed_at: null }), baseEnv);
    expect(d.state).toBe('ineligible');
    expect(d.role).toBeNull();
  });

  it('never approves anonymous users even with the master email', () => {
    expect(
      classifyAccess(user({ id: MASTER_ID, email: 'hotdeli88@gmail.com', is_anonymous: true }), baseEnv).state,
    ).toBe('ineligible');
  });

  it('treats a new sign-up as pending, a master-approved one as teacher, and a declined one as rejected', () => {
    expect(classifyAccess(user({ id: PENDING_ID, email: 'new@school.kr' }), baseEnv)).toEqual({
      state: 'pending',
      role: null,
      source: null,
    });
    expect(
      classifyAccess(
        user({ id: TEACHER_ID, email: 't@school.kr', app_metadata: { role: 'teacher', access: 'approved' } }),
        baseEnv,
      ),
    ).toEqual({ state: 'approved', role: 'teacher', source: 'approved' });
    expect(
      classifyAccess(user({ id: PENDING_ID, email: 'no@school.kr', app_metadata: { access: 'rejected' } }), baseEnv)
        .state,
    ).toBe('rejected');
  });

  it('keeps the env allowlist working and does not let other emails become master', () => {
    expect(classifyAccess(user({ id: ALLOW_ID, email: 'allow@school.kr' }), baseEnv)).toEqual({
      state: 'approved',
      role: 'teacher',
      source: 'allowlist',
    });
    const d = classifyAccess(user({ id: PENDING_ID, email: 'hotdeli88@gmail.com.evil.kr' }), baseEnv);
    expect(d.role).toBeNull();
  });
});

describe('verifyTeacherAuth with MASTER_EMAILS', () => {
  it('lets the master email in as master on its first sign-in (Google sign-up, no role set yet)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json(user({ id: MASTER_ID, email: 'hotdeli88@gmail.com' })));
    const u = await verifyTeacherAuth(authed('/api/ai/status'), baseEnv);
    expect(u).toEqual({ id: MASTER_ID, email: 'hotdeli88@gmail.com', role: 'master', accessToken: 'jwt' });
  });

  it('keeps a pending sign-up out', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json(user({ id: PENDING_ID, email: 'new@school.kr' })));
    expect(await verifyTeacherAuth(authed('/api/ai/status'), baseEnv)).toBeNull();
  });
});

describe('GET /api/access/status', () => {
  it('tells a fresh sign-up it is pending', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json(user({ id: PENDING_ID, email: 'new@school.kr' })));
    const res = await handleAccessRoute(authed('/api/access/status'), baseEnv, '/status');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ state: 'pending', role: null, email: 'new@school.kr' });
  });

  it('reports unconfirmed instead of ineligible and 401 without a token', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      json(user({ id: PENDING_ID, email: 'new@school.kr', email_confirmed_at: null })),
    );
    const res = await handleAccessRoute(authed('/api/access/status'), baseEnv, '/status');
    expect((await res.json()).state).toBe('unconfirmed');
    const anon = await handleAccessRoute(new Request('https://example.com/api/access/status'), baseEnv, '/status');
    expect(anon.status).toBe(401);
  });
});

describe('Master member approval API', () => {
  const masterSelf = user({ id: MASTER_ID, email: 'hotdeli88@gmail.com', app_metadata: { role: 'master' } });

  it('refuses non-master teachers (403) and unauthenticated calls (401)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      json(user({ id: TEACHER_ID, email: 't@school.kr', app_metadata: { role: 'teacher' } })),
    );
    const res = await handleAdminMembersRoute(authed('/api/admin/members'), baseEnv, '');
    expect(res.status).toBe(403);
    const anon = await handleAdminMembersRoute(new Request('https://example.com/api/admin/members'), baseEnv, '');
    expect(anon.status).toBe(401);
  });

  it('lists sign-ups pending first and hides unconfirmed ones', async () => {
    const users = [
      masterSelf,
      user({ id: TEACHER_ID, email: 't@school.kr', app_metadata: { role: 'teacher' }, created_at: '2026-12-09T22:23:34Z' }),
      user({ id: PENDING_ID, email: 'new@school.kr', user_metadata: { full_name: '김선생' } }),
      user({ id: ALLOW_ID, email: 'unconfirmed@school.kr', email_confirmed_at: null }),
    ];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/auth/v1/user')) return json(masterSelf);
      if (url.includes('/auth/v1/admin/users?page=1')) return json({ users });
      throw new Error(`unexpected ${url}`);
    });
    const res = await handleAdminMembersRoute(authed('/api/admin/members'), baseEnv, '');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.pendingCount).toBe(1);
    expect(body.unconfirmedCount).toBe(1);
    expect(body.members.map((m: { id: string }) => m.id)).toEqual([PENDING_ID, MASTER_ID, TEACHER_ID]);
    expect(body.members[0]).toMatchObject({ name: '김선생', state: 'pending', providers: ['google'] });
    // admin listing uses the service-role key, never the caller's JWT
    const adminCall = fetchSpy.mock.calls.find(([u]) => String(u).includes('/admin/users?'));
    expect(new Headers(adminCall?.[1]?.headers).get('Authorization')).toBe('Bearer service');
  });

  it('approves a pending sign-up by setting app_metadata.role = teacher', async () => {
    let sentBody: Record<string, unknown> | null = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/auth/v1/user')) return json(masterSelf);
      if (url.endsWith(`/auth/v1/admin/users/${PENDING_ID}`) && (!init?.method || init.method === 'GET')) {
        return json(user({ id: PENDING_ID, email: 'new@school.kr' }));
      }
      if (url.endsWith(`/auth/v1/admin/users/${PENDING_ID}`) && init?.method === 'PUT') {
        sentBody = JSON.parse(String(init.body));
        const md = (sentBody as { app_metadata: Record<string, unknown> }).app_metadata;
        return json(user({ id: PENDING_ID, email: 'new@school.kr', app_metadata: { provider: 'google', ...md } }));
      }
      throw new Error(`unexpected ${url}`);
    });
    const res = await handleAdminMembersRoute(
      authed(`/api/admin/members/${PENDING_ID}/approve`, { method: 'POST' }),
      baseEnv,
      `/${PENDING_ID}/approve`,
    );
    expect(res.status).toBe(200);
    expect(sentBody).toMatchObject({
      app_metadata: {
        provider: 'google',
        providers: ['google'],
        role: 'teacher',
        is_master: null,
        access: 'approved',
        access_decided_by: MASTER_ID,
      },
    });
    expect((await res.json()).member).toMatchObject({ id: PENDING_ID, state: 'approved', role: 'teacher' });
  });

  it('rejects by removing the role (null), preserving provider metadata, and marking access rejected', async () => {
    let sentBody: { app_metadata?: Record<string, unknown> } | null = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/auth/v1/user')) return json(masterSelf);
      if (init?.method === 'PUT') {
        sentBody = JSON.parse(String(init.body));
        return json(user({ id: TEACHER_ID, email: 't@school.kr', app_metadata: { provider: 'google', providers: ['google'], access: 'rejected' } }));
      }
      return json(user({ id: TEACHER_ID, email: 't@school.kr', app_metadata: { provider: 'google', providers: ['google'], role: 'teacher' } }));
    });
    const res = await handleAdminMembersRoute(
      authed(`/api/admin/members/${TEACHER_ID}/reject`, { method: 'POST' }),
      baseEnv,
      `/${TEACHER_ID}/reject`,
    );
    expect(res.status).toBe(200);
    expect(sentBody?.app_metadata).toMatchObject({
      provider: 'google',
      providers: ['google'],
      role: null,
      is_master: null,
      access: 'rejected',
    });
    expect((await res.json()).member.state).toBe('rejected');
  });

  it('refuses to change master accounts, the caller itself, allowlisted accounts and bad ids', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/auth/v1/user')) return json(masterSelf);
      if (init?.method === 'PUT') throw new Error('must not write');
      if (url.endsWith(`/auth/v1/admin/users/${TEACHER_ID}`)) {
        return json(user({ id: TEACHER_ID, email: 'other-master@school.kr', app_metadata: { role: 'master' } }));
      }
      if (url.endsWith(`/auth/v1/admin/users/${ALLOW_ID}`)) return json(user({ id: ALLOW_ID, email: 'allow@school.kr' }));
      return json({}, 404);
    });
    const call = (id: string, action: string) =>
      handleAdminMembersRoute(authed(`/api/admin/members/${id}/${action}`, { method: 'POST' }), baseEnv, `/${id}/${action}`);
    expect((await call(TEACHER_ID, 'reject')).status).toBe(403);
    expect((await call(MASTER_ID, 'reject')).status).toBe(400);
    expect((await call(ALLOW_ID, 'reject')).status).toBe(409);
    expect((await call('not-a-uuid', 'approve')).status).toBe(400);
    expect((await call(PENDING_ID, 'approve')).status).toBe(404);
  });
});
