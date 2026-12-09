import type { WorkerEnv } from '../env.ts';
import { hasSupabaseConfig, sbAdminFetch, verifyTeacherAuth } from '../auth.ts';
import { jsonResponse } from '../securityHeaders.ts';

const TOKEN_RE = /^[a-f0-9]{16,64}$/i;

export async function handlePublicReceiptRoute(
  request: Request,
  env: WorkerEnv,
  token: string,
): Promise<Response> {
  if (!TOKEN_RE.test(token)) {
    return jsonResponse({ error: '유효하지 않은 영수증 링크입니다.' }, 400);
  }
  if (!hasSupabaseConfig(env)) {
    return jsonResponse({ error: '공유 영수증 서버가 연결되지 않았습니다.' }, 503);
  }

  // GET /api/public/receipts/:token — Student read-only snapshot
  if (request.method === 'GET') {
    const res = await sbAdminFetch(
      env,
      `/rest/v1/receipts?share_token=eq.${encodeURIComponent(token)}&share_enabled=eq.true&select=id,serial_no,stage,snapshot,student_checks,expires_at,created_at`,
    );
    if (!res.ok) return jsonResponse({ error: '영수증을 불러오지 못했습니다.' }, 500);
    const rows = (await res.json().catch(() => [])) as Array<{
      id: string;
      serial_no: string;
      stage: string;
      snapshot: Record<string, unknown>;
      student_checks: Record<string, boolean>;
      expires_at: string;
      created_at: string;
    }>;
    const row = rows[0];
    if (!row || new Date(row.expires_at).getTime() < Date.now()) {
      return jsonResponse({ error: '만료되었거나 비공개로 전환된 영수증입니다.' }, 404);
    }
    return jsonResponse({
      serialNo: row.serial_no,
      stage: row.stage,
      snapshot: row.snapshot,
      studentChecks: row.student_checks || {},
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    });
  }

  // PATCH /api/public/receipts/:token — Student self-check toggle on tablet
  if (request.method === 'PATCH') {
    const body = (await request.json().catch(() => null)) as { checks?: Record<string, boolean> } | null;
    if (!body?.checks || typeof body.checks !== 'object') {
      return jsonResponse({ error: '체크 형식이 올바르지 않습니다.' }, 400);
    }
    const cleanChecks: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(body.checks).slice(0, 30)) {
      if (/^[a-zA-Z0-9_-]{1,40}$/.test(k) && typeof v === 'boolean') {
        cleanChecks[k] = v;
      }
    }
    const res = await sbAdminFetch(
      env,
      `/rest/v1/receipts?share_token=eq.${encodeURIComponent(token)}&share_enabled=eq.true`,
      {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ student_checks: cleanChecks }),
      },
    );
    if (!res.ok) return jsonResponse({ error: '자가 체크 저장에 실패했습니다.' }, 500);
    return jsonResponse({ ok: true, studentChecks: cleanChecks });
  }

  return jsonResponse({ error: '허용되지 않은 메서드입니다.' }, 405);
}

export async function handleTeacherReceiptsRoute(
  request: Request,
  env: WorkerEnv,
  subpath: string,
): Promise<Response> {
  const user = await verifyTeacherAuth(request, env);
  if (!user) return jsonResponse({ error: '로그인이 필요합니다.' }, 401);
  if (!hasSupabaseConfig(env)) return jsonResponse({ error: 'Supabase 미연결 상태입니다.' }, 503);

  // POST /api/receipts — Create receipt snapshot + share token
  if (subpath === '' && request.method === 'POST') {
    const body = (await request.json().catch(() => null)) as {
      caseId?: string | null;
      serialNo?: string;
      stage?: string;
      studentLabel?: string;
      unitLabel?: string;
      snapshot?: Record<string, unknown>;
      expireDays?: number;
    } | null;
    if (!body?.snapshot || !body?.stage || !body?.serialNo) {
      return jsonResponse({ error: '영수증 데이터가 누락되었습니다.' }, 400);
    }
    const expireDays = Math.max(1, Math.min(90, Number(body.expireDays) || 30));
    const expiresAt = new Date(Date.now() + expireDays * 86400_000).toISOString();
    const res = await sbAdminFetch(env, '/rest/v1/receipts', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        case_id: body.caseId || null,
        teacher_id: user.id,
        serial_no: String(body.serialNo).slice(0, 40),
        stage: body.stage,
        student_label: String(body.studentLabel || '').slice(0, 40),
        unit_label: String(body.unitLabel || '').slice(0, 80),
        snapshot: body.snapshot,
        share_enabled: true,
        expires_at: expiresAt,
      }),
    });
    if (!res.ok) return jsonResponse({ error: '영수증 발급 저장에 실패했습니다.' }, 500);
    const rows = (await res.json()) as Array<{
      id: string;
      share_token: string;
      serial_no: string;
      stage: string;
      expires_at: string;
      created_at: string;
    }>;
    const r = rows[0];
    const origin = new URL(request.url).origin;
    return jsonResponse({
      id: r.id,
      shareToken: r.share_token,
      shareUrl: `${origin}/r/${r.share_token}`,
      serialNo: r.serial_no,
      stage: r.stage,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
    });
  }

  // GET /api/receipts — List teacher's recent receipts
  if (subpath === '' && request.method === 'GET') {
    const res = await sbAdminFetch(
      env,
      `/rest/v1/receipts?teacher_id=eq.${encodeURIComponent(user.id)}&order=created_at.desc&limit=50`,
    );
    if (!res.ok) return jsonResponse({ error: '영수증 목록 조회에 실패했습니다.' }, 500);
    const rows = await res.json();
    return jsonResponse({ items: rows });
  }

  return jsonResponse({ error: '알 수 없는 영수증 경로입니다.' }, 404);
}
