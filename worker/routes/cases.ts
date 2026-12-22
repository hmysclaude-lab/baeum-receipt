import type { WorkerEnv } from '../env.ts';
import { AuthServiceUnavailableError, hasSupabaseConfig, sbAdminFetch, verifyTeacherAuth } from '../auth.ts';
import { jsonResponse } from '../securityHeaders.ts';
import { atiEnabled } from '../ati/config.ts';
import { closeAtiLinkIfUnused } from '../ati/links.ts';
import { loadCaseReceipts, purgeReceiptInk } from './live.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * DELETE /api/cases/:id. The database deletes the case's rows and stops its receipts, but the students' ink also lives
 * in the case's room, which the database cannot reach. So the room is emptied first, and the case is deleted only
 * when that worked: otherwise the teacher is told, still has the case, and can delete it again.
 */
export async function handleCasesRoute(request: Request, env: WorkerEnv, subpath: string): Promise<Response> {
  let user;
  try {
    user = await verifyTeacherAuth(request, env);
  } catch (err) {
    if (err instanceof AuthServiceUnavailableError) return jsonResponse({ error: err.message }, 503);
    return jsonResponse({ error: '인증 처리 중 오류가 발생했습니다.' }, 500);
  }
  if (!user) return jsonResponse({ error: '로그인이 필요합니다.' }, 401);
  if (!hasSupabaseConfig(env)) return jsonResponse({ error: 'Supabase 미연결 상태입니다.' }, 503);
  const id = subpath.slice(1);
  if (!UUID_RE.test(id)) return jsonResponse({ error: '잘못된 사례 ID입니다.' }, 400);
  if (request.method !== 'DELETE') return jsonResponse({ error: '허용되지 않은 메서드입니다.' }, 405);

  const mine = `teacher_id=eq.${encodeURIComponent(user.id)}`;
  const failed = (error: string) => jsonResponse({ error }, 503);
  try {
    const found = await sbAdminFetch(env, `/rest/v1/cases?id=eq.${id}&${mine}&select=id`);
    if (!found.ok) return failed('사례를 삭제하지 못했습니다. 잠시 뒤 다시 삭제해 주세요.');
    // Deleted already (another device), or never this teacher's: nothing to do either way.
    if (!((await found.json()) as unknown[]).length) return jsonResponse({ ok: true });

    const receipts = await loadCaseReceipts(env, id, user.id);
    // Sharing stops first. A room keeps the notes of receipts that are still shared, and no student should be able to
    // open the case again between here and its deletion.
    const stopped = await sbAdminFetch(env, `/rest/v1/receipts?case_id=eq.${id}&${mine}&share_enabled=eq.true`, {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ share_enabled: false }),
    });
    if (!stopped.ok) return failed('사례를 삭제하지 못했습니다. 잠시 뒤 다시 삭제해 주세요.');
    let purged = true;
    for (const row of receipts) if (!(await purgeReceiptInk(env, row))) purged = false;
    if (atiEnabled(env)) await closeAtiLinkIfUnused(env, { caseId: id }, 'revoked').catch(() => false);
    if (!purged) return failed('학생 풀이 기록을 지우지 못해 사례를 남겨 두었습니다. 학생 링크는 닫았습니다. 잠시 뒤 다시 삭제해 주세요.');

    const deleted = await sbAdminFetch(env, `/rest/v1/cases?id=eq.${id}&${mine}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
    if (!deleted.ok) return failed('사례를 삭제하지 못했습니다. 학생 링크는 닫았습니다. 잠시 뒤 다시 삭제해 주세요.');
    return jsonResponse({ ok: true });
  } catch (err) {
    console.error('case_delete_failed', err instanceof Error ? err.message : 'error');
    return failed('사례를 삭제하지 못했습니다. 잠시 뒤 다시 삭제해 주세요.');
  }
}
