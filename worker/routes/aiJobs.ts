import { AuthServiceUnavailableError, checkRateLimit, clientIpFromRequest, verifyTeacherAuth } from '../auth.ts';
import type { WorkerEnv } from '../env.ts';
import { jsonResponse, readBodyCapped } from '../securityHeaders.ts';

export async function handleAiJobsRoute(request: Request, env: WorkerEnv, subpath: string): Promise<Response> {
  const user = await verifyTeacherAuth(request, env).catch((error: unknown) => {
    if (error instanceof AuthServiceUnavailableError) return undefined;
    throw error;
  });
  if (user === undefined) return jsonResponse({ error: '인증 서버와 연결할 수 없습니다.' }, 503);
  if (!user) return jsonResponse({ error: '승인된 교사 계정으로 로그인해 주세요.' }, 401);
  if (!env.AI_JOBS) return jsonResponse({ error: 'AI 작업 서버가 준비되지 않았습니다.' }, 503);

  let body: string | undefined;
  if (!subpath && request.method === 'POST') {
    if (
      !checkRateLimit(`ai:t:${user.id}`, 30, 60_000) ||
      !checkRateLimit(`ai:ip:${clientIpFromRequest(request)}`, 120, 60_000)
    ) {
      return jsonResponse({ error: '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' }, 429);
    }
    // Images travel by private photo ID. The request contains only prompt text, items and figure specs.
    const read = await readBodyCapped(request, 2 * 1024 * 1024);
    if (!read.ok) return jsonResponse({ error: 'AI 작업 요청이 너무 큽니다.' }, 413);
    body = read.text;
  }
  const stub = env.AI_JOBS.get(env.AI_JOBS.idFromName(user.id));
  const internal = new URL('https://ai-jobs' + (subpath || '/'));
  if (!subpath && request.method === 'GET') {
    const cursor = new URL(request.url).searchParams.get('cursor');
    if (cursor) internal.searchParams.set('cursor', cursor);
  }
  return stub.fetch(internal.toString(), {
    method: request.method,
    body,
    headers: { 'X-Teacher-Id': user.id },
  });
}
