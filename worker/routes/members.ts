import type { WorkerEnv } from '../env.ts';
import {
  AuthServiceUnavailableError,
  checkRateLimit,
  classifyAccess,
  fetchSupabaseUser,
  hasSupabaseConfig,
  sbAdminFetch,
  verifyTeacherAuth,
  type AccessDecision,
  type SupabaseUserRecord,
} from '../auth.ts';
import { jsonResponse } from '../securityHeaders.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ADMIN_PAGE_SIZE = 200;
const ADMIN_MAX_PAGES = 10;

export interface MemberSummary {
  id: string;
  email: string;
  name: string | null;
  providers: string[];
  createdAt: string | null;
  lastSignInAt: string | null;
  state: 'approved' | 'pending' | 'rejected';
  role: 'master' | 'teacher' | null;
  source: AccessDecision['source'];
  decidedAt: string | null;
  /** Providers with a saved personal API key (never the key or its mask). */
  personalKeys?: Array<'anthropic' | 'gemini'>;
  personalKeyFirst?: boolean;
}

/**
 * Attaches personal-key badges (provider names + "개인 키로 연결") to the member list for the master view.
 * Best effort: a failed lookup leaves the list without badges rather than failing the page.
 */
async function attachPersonalKeyBadges(env: WorkerEnv, members: MemberSummary[]): Promise<void> {
  if (!members.length) return;
  try {
    const [keysRes, profRes] = await Promise.all([
      sbAdminFetch(env, '/rest/v1/teacher_api_keys?select=teacher_id,provider'),
      sbAdminFetch(env, '/rest/v1/teacher_profiles?personal_key_first=eq.true&select=id'),
    ]);
    if (!keysRes.ok) return;
    const keys = (await keysRes.json().catch(() => [])) as Array<{ teacher_id: string; provider: string }>;
    const first = profRes.ok ? new Set(((await profRes.json().catch(() => [])) as Array<{ id: string }>).map((r) => r.id)) : new Set<string>();
    const byTeacher = new Map<string, Array<'anthropic' | 'gemini'>>();
    for (const k of keys) {
      if (k.provider !== 'anthropic' && k.provider !== 'gemini') continue;
      const list = byTeacher.get(k.teacher_id) ?? [];
      list.push(k.provider);
      byTeacher.set(k.teacher_id, list);
    }
    for (const m of members) {
      const list = byTeacher.get(m.id);
      if (list?.length) {
        m.personalKeys = list.sort();
        m.personalKeyFirst = first.has(m.id);
      }
    }
  } catch (err) {
    console.error('member_personal_key_badges_failed', err);
  }
}

function toMemberSummary(u: SupabaseUserRecord, decision: AccessDecision): MemberSummary | null {
  if (!u.id || decision.state === 'ineligible') return null;
  const meta = u.app_metadata || {};
  const um = u.user_metadata || {};
  const rawName = typeof um.full_name === 'string' ? um.full_name : typeof um.name === 'string' ? um.name : '';
  const providers = Array.isArray(meta.providers)
    ? meta.providers.filter((p): p is string => typeof p === 'string').slice(0, 5)
    : typeof meta.provider === 'string'
      ? [meta.provider]
      : [];
  return {
    id: u.id,
    email: (u.email || '').trim().toLowerCase(),
    name: rawName.trim().slice(0, 80) || null,
    providers,
    createdAt: u.created_at || null,
    lastSignInAt: u.last_sign_in_at || null,
    state: decision.state,
    role: decision.role,
    source: decision.source,
    decidedAt: typeof meta.access_decided_at === 'string' ? meta.access_decided_at : null,
  };
}

const STATE_ORDER: Record<MemberSummary['state'], number> = { pending: 0, approved: 1, rejected: 2 };

function sortMembers(list: MemberSummary[]): MemberSummary[] {
  return list.sort((a, b) => {
    const byState = STATE_ORDER[a.state] - STATE_ORDER[b.state];
    if (byState !== 0) return byState;
    return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
  });
}

async function listAllAuthUsers(env: WorkerEnv): Promise<SupabaseUserRecord[] | null> {
  const out: SupabaseUserRecord[] = [];
  for (let page = 1; page <= ADMIN_MAX_PAGES; page += 1) {
    const res = await sbAdminFetch(env, `/auth/v1/admin/users?page=${page}&per_page=${ADMIN_PAGE_SIZE}`);
    if (!res.ok) {
      console.error('admin_list_users_failed', res.status);
      return null;
    }
    const body = (await res.json().catch(() => null)) as { users?: SupabaseUserRecord[] } | null;
    const users = Array.isArray(body?.users) ? body.users : [];
    out.push(...users);
    if (users.length < ADMIN_PAGE_SIZE) break;
  }
  return out;
}

async function getAuthUser(env: WorkerEnv, id: string): Promise<SupabaseUserRecord | null | 'error'> {
  const res = await sbAdminFetch(env, `/auth/v1/admin/users/${encodeURIComponent(id)}`);
  if (res.status === 404) return null;
  if (!res.ok) {
    console.error('admin_get_user_failed', res.status);
    return 'error';
  }
  const body = (await res.json().catch(() => null)) as SupabaseUserRecord | null;
  return body?.id ? body : null;
}

/**
 * GET /api/access/status — any signed-in user (approved or not) learns their own access state,
 * so a fresh sign-up sees "승인 대기" instead of a generic "not authorized".
 */
export async function handleAccessRoute(request: Request, env: WorkerEnv, subpath: string): Promise<Response> {
  if (subpath !== '/status' || request.method !== 'GET') {
    return jsonResponse({ error: '알 수 없는 경로입니다.' }, 404);
  }
  let resolved;
  try {
    resolved = await fetchSupabaseUser(request, env);
  } catch (err) {
    if (err instanceof AuthServiceUnavailableError) return jsonResponse({ error: err.message }, 503);
    return jsonResponse({ error: '인증 처리 중 오류가 발생했습니다.' }, 500);
  }
  if (!resolved?.user.id) {
    return jsonResponse({ error: '로그인이 필요합니다.' }, 401);
  }
  if (!checkRateLimit(`access:${resolved.user.id}`, 30, 60_000)) {
    return jsonResponse({ error: '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' }, 429);
  }
  const decision = classifyAccess(resolved.user, env);
  return jsonResponse({
    ok: true,
    state: decision.state === 'ineligible' ? 'unconfirmed' : decision.state,
    role: decision.role,
    email: (resolved.user.email || '').trim().toLowerCase(),
  });
}

/**
 * Master-only member approval:
 *   GET  /api/admin/members                 — every confirmed sign-up with its access state
 *   POST /api/admin/members/:id/approve     — grant teacher access (app_metadata.role = 'teacher')
 *   POST /api/admin/members/:id/reject      — decline a request or revoke an approved teacher
 */
export async function handleAdminMembersRoute(
  request: Request,
  env: WorkerEnv,
  subpath: string,
): Promise<Response> {
  let user;
  try {
    user = await verifyTeacherAuth(request, env);
  } catch (err) {
    if (err instanceof AuthServiceUnavailableError) return jsonResponse({ error: err.message }, 503);
    return jsonResponse({ error: '인증 처리 중 오류가 발생했습니다.' }, 500);
  }
  if (!user) return jsonResponse({ error: '로그인이 필요합니다.' }, 401);
  if (user.role !== 'master') return jsonResponse({ error: '마스터 계정만 회원 승인을 관리할 수 있습니다.' }, 403);
  if (!hasSupabaseConfig(env)) {
    return jsonResponse({ error: 'Supabase 서버 설정이 연결되지 않았습니다.' }, 503);
  }

  if ((subpath === '' || subpath === '/') && request.method === 'GET') {
    if (!checkRateLimit(`admin:list:${user.id}`, 30, 60_000)) {
      return jsonResponse({ error: '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' }, 429);
    }
    const users = await listAllAuthUsers(env);
    if (!users) return jsonResponse({ error: '회원 목록을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.' }, 503);
    let unconfirmedCount = 0;
    const members: MemberSummary[] = [];
    for (const u of users) {
      const decision = classifyAccess(u, env);
      if (decision.state === 'ineligible') {
        if (!u.is_anonymous) unconfirmedCount += 1;
        continue;
      }
      const m = toMemberSummary(u, decision);
      if (m) members.push(m);
    }
    sortMembers(members);
    await attachPersonalKeyBadges(env, members);
    return jsonResponse({
      ok: true,
      members,
      pendingCount: members.filter((m) => m.state === 'pending').length,
      unconfirmedCount,
    });
  }

  const match = /^\/([^/]+)\/(approve|reject)$/.exec(subpath);
  if (match && request.method === 'POST') {
    const [, targetId, action] = match;
    if (!UUID_RE.test(targetId)) return jsonResponse({ error: '잘못된 회원 ID입니다.' }, 400);
    if (targetId === user.id) return jsonResponse({ error: '자기 계정의 승인 상태는 바꿀 수 없습니다.' }, 400);
    if (!checkRateLimit(`admin:decide:${user.id}`, 30, 60_000)) {
      return jsonResponse({ error: '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' }, 429);
    }

    const target = await getAuthUser(env, targetId);
    if (target === 'error') return jsonResponse({ error: '회원 정보를 불러오지 못했습니다.' }, 503);
    if (!target) return jsonResponse({ error: '회원을 찾을 수 없습니다.' }, 404);
    const before = classifyAccess(target, env);
    if (before.state === 'ineligible') {
      return jsonResponse({ error: '이메일 확인이 끝나지 않은 계정은 승인하거나 거절할 수 없습니다.' }, 409);
    }
    if (before.role === 'master') {
      return jsonResponse({ error: '마스터 계정의 권한은 여기서 바꿀 수 없습니다.' }, 403);
    }
    if (action === 'reject' && before.source === 'allowlist') {
      return jsonResponse(
        { error: '서버 허용목록(ALLOWED_TEACHER_EMAILS)으로 승인된 계정입니다. 허용목록에서 빼야 거절됩니다.' },
        409,
      );
    }

    const decidedAt = new Date().toISOString();
    const existingMeta =
      target.app_metadata && typeof target.app_metadata === 'object' ? { ...target.app_metadata } : {};
    const appMetadata =
      action === 'approve'
        ? {
            ...existingMeta,
            role: 'teacher',
            is_master: null,
            access: 'approved',
            access_decided_at: decidedAt,
            access_decided_by: user.id,
          }
        : // Preserve provider/providers while clearing teacher role (null removes key in GoTrue merge) and marking rejected.
          {
            ...existingMeta,
            role: null,
            is_master: null,
            access: 'rejected',
            access_decided_at: decidedAt,
            access_decided_by: user.id,
          };
    const res = await sbAdminFetch(env, `/auth/v1/admin/users/${encodeURIComponent(targetId)}`, {
      method: 'PUT',
      body: JSON.stringify({ app_metadata: appMetadata }),
    });
    if (!res.ok) {
      console.error('admin_member_decision_failed', action, res.status);
      return jsonResponse({ error: '승인 상태를 저장하지 못했습니다.' }, 502);
    }
    const updated = (await res.json().catch(() => null)) as SupabaseUserRecord | null;
    const after = updated?.id ? classifyAccess(updated, env) : null;
    const member = updated && after ? toMemberSummary(updated, after) : null;
    // Keep the personal-key badges on the row the master just approved/rejected.
    if (member) await attachPersonalKeyBadges(env, [member]);
    console.log('admin_member_decision', { action, by: user.id, target: targetId, state: after?.state ?? null });
    return jsonResponse({ ok: true, member });
  }

  return jsonResponse({ error: '알 수 없는 회원 관리 경로입니다.' }, 404);
}
