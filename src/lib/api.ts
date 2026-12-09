import type {
  AiProviderStatus,
  AiResponseMeta,
  DiagnosticQuestion,
  ExpressResult,
  FeedbackResult,
  ReceiptSnapshot,
  ReconstructedItem,
  ScanResult,
  StoredReceipt,
  StudentCase,
  VariantDifficulty,
} from '../types/domain.ts';
import { getAccessToken, getSupabase, isSupabaseConfigured } from './supabase.ts';
import { verifyCalculationExpr } from './math.ts';
import { gateFigure } from './figure/gate.ts';
import { figureRevealsAnswer } from './figure/variantFigureGuard.ts';

const LOCAL_CASES_KEY = 'baeum_receipt_cases_v1';
const LOCAL_RECEIPTS_KEY = 'baeum_receipt_receipts_v1';
const LOCAL_SERIAL_KEY = 'baeum_receipt_serial_v1';

export class PersonalKeyRequiredClientError extends Error {
  override readonly name = 'PersonalKeyRequiredClientError';
  constructor(
    message: string,
    readonly tiersAttempted: string[],
  ) {
    super(message);
  }
}

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = await getAccessToken();
  const headers = new Headers(init.headers || {});
  if (!headers.has('Content-Type') && init.body) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) headers.set('Authorization', `Bearer ${token}`);

  const res = await fetch(path, { ...init, headers });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    if (res.status === 402 && data.code === 'PERSONAL_KEY_REQUIRED') {
      throw new PersonalKeyRequiredClientError(
        String(data.error || '개인 API 키가 필요합니다.'),
        Array.isArray(data.tiersAttempted) ? data.tiersAttempted.map(String) : [],
      );
    }
    throw new Error(String(data.error || `요청 실패 (${res.status})`));
  }
  return data as T;
}

export async function fetchAiStatus(): Promise<AiProviderStatus> {
  try {
    return await apiFetch<AiProviderStatus>('/api/ai/status');
  } catch {
    return {
      mode: 'local-offline',
      tier1Claude: { configured: false, available: false, model: 'claude-sonnet-4-6', dailyUsed: 0, dailyLimit: 200 },
      tier2Vertex: {
        configured: false,
        available: false,
        model: 'gemini-4-neon',
        thinkingLevel: 'XHIGH',
        fallbackModel: 'gemini-4-hydrogen',
        dailyUsed: 0,
        dailyLimit: 400,
      },
      tier3PersonalKey: { anthropicSaved: false, anthropicMask: null, geminiSaved: false, geminiMask: null },
      teacherDailyUsed: 0,
      teacherDailyLimit: 40,
      activeTier: 0,
      photoRetentionDays: 14,
    };
  }
}

export async function callScanAi(payload: {
  unitLabel: string;
  unitId: string;
  standardsText: string;
  problem: string;
  prereqCatalog: string;
  bankReference: string;
  image?: { base64: string; mimeType: string } | null;
}): Promise<{ result: ScanResult; meta: AiResponseMeta }> {
  const res = await apiFetch<{ result: Record<string, unknown>; meta: AiResponseMeta }>('/api/ai/scan', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  const raw = res.result;
  const qs = Array.isArray(raw.questions) ? raw.questions : [];
  const normalized: ScanResult = {
    problemSummary: String(raw.problemSummary || ''),
    steps: Array.isArray(raw.steps) ? raw.steps.map(String) : [],
    prereq: Array.isArray(raw.prereq)
      ? raw.prereq.map((p: Record<string, unknown>) => ({
          unitId: p.unitId ? String(p.unitId) : null,
          concept: String(p.concept || ''),
          why: String(p.why || ''),
          grade: p.grade === 'background' ? 'background' : 'direct',
        }))
      : [],
    questions: qs.map((q: Record<string, unknown>, i: number) => ({
      id: `q_scan_${Date.now()}_${i}`,
      unitId: q.unitId ? String(q.unitId) : null,
      kind: String(q.kind || '확인 질문'),
      text: String(q.text || ''),
      purpose: q.purpose ? String(q.purpose) : '',
      lookFor: Array.isArray(q.lookFor) ? q.lookFor.map(String) : [],
      answer: String(q.answer || ''),
      ifStuck: q.ifStuck ? String(q.ifStuck) : '',
      supportLevel: 'unselected',
    })),
    scopeNote: raw.scopeNote ? String(raw.scopeNote) : undefined,
  };
  return { result: normalized, meta: res.meta };
}

export async function callExpressAi(payload: {
  unitLabel: string;
  unitId: string;
  standardsText: string;
  problem: string;
  memo: string;
  fixedTranscript?: string;
  scanSummary?: string;
  prereqCatalog: string;
  image?: { base64: string; mimeType: string } | null;
}): Promise<{ result: ExpressResult; meta: AiResponseMeta }> {
  const res = await apiFetch<{ result: Record<string, unknown>; meta: AiResponseMeta }>('/api/ai/express', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  const r = res.result;
  const resVal = r.result === '정답' || r.result === '부분 정답' ? r.result : '오답';
  const qs = Array.isArray(r.questions) ? r.questions : [];
  const normalized: ExpressResult = {
    problemUnitId: r.problemUnitId ? String(r.problemUnitId) : payload.unitId,
    transcript: payload.fixedTranscript || String(r.transcript || ''),
    transcriptConfirmed: Boolean(payload.fixedTranscript),
    workType:
      r.workType === '답만 씀' || r.workType === '빈칸' || r.workType === '풀이 있음'
        ? r.workType
        : '풀이 있음',
    result: resVal,
    errorType: String(r.errorType || '개념 이해'),
    studentAnswer: String(r.studentAnswer || ''),
    correctAnswer: String(r.correctAnswer || ''),
    diagnosis: String(r.diagnosis || ''),
    rootUnitId: r.rootUnitId ? String(r.rootUnitId) : null,
    rootConcept: String(r.rootConcept || ''),
    remedy: String(r.remedy || ''),
    focus: String(r.focus || ''),
    analysis: String(r.analysis || ''),
    strength: String(r.strength || ''),
    understandingEvidence: Array.isArray(r.understandingEvidence)
      ? r.understandingEvidence.map((e: Record<string, unknown>) => ({
          segmentId: String(e.segmentId || 'line-1'),
          quote: String(e.quote || ''),
          status:
            e.status === 'demonstrated' || e.status === 'partial' || e.status === 'needs_check'
              ? e.status
              : 'insufficient_evidence',
          interpretation: String(e.interpretation || ''),
        }))
      : [],
    errorObservations: Array.isArray(r.errorObservations)
      ? r.errorObservations.map((o: Record<string, unknown>) => ({
          segmentId: String(o.segmentId || 'line-1'),
          quote: String(o.quote || ''),
          label: String(o.label || '관찰 제안'),
          reason: String(o.reason || ''),
          teacherDecision: 'pending',
        }))
      : [],
    questions: qs.map((q: Record<string, unknown>, i: number) => ({
      id: `q_ex_${Date.now()}_${i}`,
      unitId: q.unitId ? String(q.unitId) : null,
      kind: String(q.kind || '선수 개념 질문'),
      text: String(q.text || ''),
      purpose: q.purpose ? String(q.purpose) : '',
      lookFor: Array.isArray(q.lookFor) ? q.lookFor.map(String) : [],
      answer: String(q.answer || ''),
      ifStuck: q.ifStuck ? String(q.ifStuck) : '',
      supportLevel: 'unselected',
    })),
    basicItem:
      r.basicItem && typeof r.basicItem === 'object'
        ? {
            text: String((r.basicItem as Record<string, unknown>).text || ''),
            answer: String((r.basicItem as Record<string, unknown>).answer || ''),
          }
        : null,
  };
  return { result: normalized, meta: res.meta };
}

export async function callFeedbackAi(payload: {
  unitLabel: string;
  problem: string;
  transcript: string;
  diagnosis: string;
  errorType: string;
  remedy: string;
  studentAnswer: string;
  correctAnswer: string;
  memo: string;
  scanMarksSummary: string;
  supportSummary: string;
}): Promise<{ result: FeedbackResult; meta: AiResponseMeta }> {
  const res = await apiFetch<{ result: { strategies?: Array<{ name?: string; how?: string }> }; meta: AiResponseMeta }>(
    '/api/ai/feedback',
    { method: 'POST', body: JSON.stringify(payload) },
  );
  return {
    result: {
      strategies: (res.result.strategies || [])
        .filter((s) => s?.name)
        .slice(0, 3)
        .map((s) => ({ name: String(s.name), how: String(s.how || '') })),
      usedScanSignals: Boolean(payload.scanMarksSummary && payload.scanMarksSummary !== '기록 없음'),
    },
    meta: res.meta,
  };
}

export async function callSimplerQuestionAi(payload: {
  unitLabel: string;
  originalQuestion: string;
  studentResponse: string;
  prereqCatalog: string;
  depth: number;
  parentQuestionId: string;
}): Promise<{ question: DiagnosticQuestion; meta: AiResponseMeta }> {
  const res = await apiFetch<{ result: Record<string, unknown>; meta: AiResponseMeta }>('/api/ai/simpler-question', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  const q = res.result;
  return {
    question: {
      id: `q_simpler_${Date.now()}`,
      unitId: q.unitId ? String(q.unitId) : null,
      kind: '한 단계 쉬운 질문',
      text: String(q.text || ''),
      purpose: String(q.purpose || ''),
      lookFor: Array.isArray(q.lookFor) ? q.lookFor.map(String) : [],
      answer: String(q.answer || ''),
      ifStuck: String(q.ifStuck || ''),
      supportLevel: 'unselected',
      parentQuestionId: payload.parentQuestionId,
      simplerDepth: payload.depth,
    },
    meta: res.meta,
  };
}

export async function callReconstructAi(payload: {
  unitLabel: string;
  originalProblem: string;
  diagnosis?: string;
  correctAnswer?: string;
  difficulty: VariantDifficulty;
  count: number;
  existingSummaries: string[];
  image?: { base64: string; mimeType: string } | null;
}): Promise<{ original: string; items: ReconstructedItem[]; meta: AiResponseMeta }> {
  const res = await apiFetch<{
    result: { original?: string; items?: Array<Record<string, unknown>> };
    meta: AiResponseMeta;
  }>('/api/ai/reconstruct', {
    method: 'POST',
    body: JSON.stringify(payload),
  });

  const rawItems = Array.isArray(res.result.items) ? res.result.items : [];
  const items: ReconstructedItem[] = rawItems.map((raw, idx) => {
    const ansObj = (raw.answer || {}) as Record<string, unknown>;
    const canonical = String(ansObj.canonical || '');
    const choices = Array.isArray(raw.choices)
      ? raw.choices.map((c: Record<string, unknown>, ci: number) => ({
          id: String(c.id || ci + 1),
          text: String(c.text || ''),
        }))
      : [];
    const prompt = String(raw.prompt || '');
    const checkExpr = raw.checkExpr ? String(raw.checkExpr) : '';
    const checkWarning = verifyCalculationExpr(checkExpr, canonical);

    // Run REAL Atimath gateFigure + figureRevealsAnswer guard!
    let checkedFigure: ReconstructedItem['figure'] = null;
    let figureGuardWarning: string | null = null;
    if (raw.figure && typeof raw.figure === 'object') {
      const gated = gateFigure(raw.figure);
      if (gated.ok) {
        const leak = figureRevealsAnswer(gated.spec, {
          prompt,
          choices,
          answer: {
            choiceId: ansObj.choiceId ? String(ansObj.choiceId) : '',
            canonical,
            acceptable: Array.isArray(ansObj.acceptable) ? ansObj.acceptable.map(String) : [],
          },
        });
        if (leak) {
          figureGuardWarning = `정답 노출 차단 가드: ${leak} (그림 자동 제외)`;
          checkedFigure = null;
        } else {
          checkedFigure = gated.spec;
        }
      } else {
        figureGuardWarning = '도형 좌표 검증 실패로 텍스트 설명만 유지했습니다.';
      }
    }

    const analysisObj = (raw.analysis || {}) as Record<string, unknown>;
    return {
      id: `rec_${Date.now()}_${idx}`,
      title: String(raw.title || `재구성 문항 ${idx + 1}`),
      conceptTag: String(raw.conceptTag || payload.unitLabel),
      difficulty:
        raw.difficulty === 'similar' || raw.difficulty === 'harder' ? raw.difficulty : payload.difficulty,
      responseKind:
        raw.responseKind === 'multiple-choice' ||
        raw.responseKind === 'text-input' ||
        raw.responseKind === 'essay'
          ? raw.responseKind
          : 'math-input',
      originalProblem: String(res.result.original || payload.originalProblem),
      prompt,
      choices,
      answer: {
        choiceId: ansObj.choiceId ? String(ansObj.choiceId) : '',
        canonical,
        acceptable: Array.isArray(ansObj.acceptable) ? ansObj.acceptable.map(String) : [],
      },
      hint: String(raw.hint || ''),
      explanation: String(raw.explanation || ''),
      analysis: {
        strategy: String(analysisObj.strategy || ''),
        commonMistake: String(analysisObj.commonMistake || ''),
      },
      solutionSteps: Array.isArray(raw.solutionSteps) ? raw.solutionSteps.map(String) : [],
      keptCondition: raw.keptCondition ? String(raw.keptCondition) : '',
      checkExpr,
      checkWarning,
      figureText: raw.figureText ? String(raw.figureText) : '',
      figure: checkedFigure,
      figureGuardWarning,
      providerTier: res.meta.tier,
      modelUsed: res.meta.model,
      createdAt: new Date().toISOString(),
    };
  });

  return {
    original: String(res.result.original || payload.originalProblem),
    items,
    meta: res.meta,
  };
}

// ============================================================================
// Persistence: Supabase Postgres (when signed in) + Local fallback (instant UX)
// ============================================================================
export function nextReceiptSerial(prefix: string): string {
  const cur = Number(localStorage.getItem(LOCAL_SERIAL_KEY) || '0') + 1;
  localStorage.setItem(LOCAL_SERIAL_KEY, String(cur));
  const d = new Date();
  return `${prefix}-${String(d.getFullYear() % 100).padStart(2, '0')}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(cur).padStart(3, '0')}`;
}

export async function loadCases(): Promise<StudentCase[]> {
  const sb = getSupabase();
  if (sb) {
    const { data: sess } = await sb.auth.getSession();
    if (sess.session?.user) {
      const { data: rows } = await sb
        .from('cases')
        .select('*, case_followups(*)')
        .eq('archived', false)
        .order('updated_at', { ascending: false })
        .limit(100);
      if (rows) {
        return rows.map((r: Record<string, unknown>) => ({
          id: String(r.id),
          title: String(r.title || '학습 사례'),
          studentLabel: String(r.student_label || ''),
          schoolLevel: (r.school_level as StudentCase['schoolLevel']) || 'middle',
          unitId: r.unit_id ? String(r.unit_id) : null,
          standardIds: (r.standard_ids as string[]) || [],
          typeRefs: (r.type_refs as string[]) || [],
          currentStage: (r.current_stage as StudentCase['currentStage']) || 'scan',
          evidenceVersion: Number(r.evidence_version || 1),
          sourceConfirmed: Boolean(r.source_confirmed),
          staleStages: (r.stale_stages as StudentCase['staleStages']) || [],
          scan: r.scan_state as StudentCase['scan'],
          express: r.express_state as StudentCase['express'],
          feedback: r.feedback_state as StudentCase['feedback'],
          reflect: r.reflect_state as StudentCase['reflect'],
          followups: Array.isArray(r.case_followups)
            ? (r.case_followups as Array<Record<string, unknown>>).map((f) => ({
                id: String(f.id),
                caseId: String(f.case_id),
                checkpoint: f.checkpoint as 'immediate' | 'delayed_7d' | 'custom',
                dueAt: String(f.due_at),
                completedAt: f.completed_at ? String(f.completed_at) : null,
                promptText: String(f.prompt_text || ''),
                studentResponse: String(f.student_response || ''),
                supportLevel: (f.support_level as StudentCase['followups'][0]['supportLevel']) || 'unselected',
                observationStatus: (f.observation_status as StudentCase['followups'][0]['observationStatus']) || 'pending',
                teacherNote: String(f.teacher_note || ''),
                createdAt: String(f.created_at),
              }))
            : [],
          createdAt: String(r.created_at),
          updatedAt: String(r.updated_at),
        }));
      }
    }
  }
  try {
    const raw = localStorage.getItem(LOCAL_CASES_KEY);
    return raw ? (JSON.parse(raw) as StudentCase[]) : [];
  } catch {
    return [];
  }
}

export async function saveCaseRecord(c: StudentCase): Promise<StudentCase> {
  const updated = { ...c, updatedAt: new Date().toISOString() };

  // Always cache locally for instant UX
  try {
    const existing = JSON.parse(localStorage.getItem(LOCAL_CASES_KEY) || '[]') as StudentCase[];
    const idx = existing.findIndex((x) => x.id === updated.id);
    if (idx >= 0) existing[idx] = updated;
    else existing.unshift(updated);
    localStorage.setItem(LOCAL_CASES_KEY, JSON.stringify(existing.slice(0, 100)));
  } catch {
    // ignore quota error
  }

  // Sync to Supabase Postgres when authenticated
  const sb = getSupabase();
  if (sb) {
    const { data: sess } = await sb.auth.getSession();
    if (sess.session?.user) {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(updated.id);
      const payload = {
        ...(isUuid ? { id: updated.id } : {}),
        teacher_id: sess.session.user.id,
        title: updated.title,
        student_label: updated.studentLabel,
        school_level: updated.schoolLevel,
        unit_id: updated.unitId,
        standard_ids: updated.standardIds,
        type_refs: updated.typeRefs,
        current_stage: updated.currentStage,
        evidence_version: updated.evidenceVersion,
        source_confirmed: updated.sourceConfirmed,
        stale_stages: updated.staleStages,
        scan_state: updated.scan,
        express_state: updated.express,
        feedback_state: updated.feedback,
        reflect_state: updated.reflect,
      };
      const { data } = await sb.from('cases').upsert(payload).select('id').single();
      if (data?.id) updated.id = data.id;
    }
  }
  return updated;
}

export async function deleteCaseRecord(id: string): Promise<void> {
  try {
    const existing = JSON.parse(localStorage.getItem(LOCAL_CASES_KEY) || '[]') as StudentCase[];
    localStorage.setItem(LOCAL_CASES_KEY, JSON.stringify(existing.filter((x) => x.id !== id)));
  } catch {
    // ignore
  }
  const sb = getSupabase();
  if (sb && /^[0-9a-f-]{36}$/i.test(id)) {
    const { data: sess } = await sb.auth.getSession();
    if (sess.session?.user) {
      await sb.from('cases').delete().eq('id', id);
    }
  }
}

export async function issueShareableReceipt(params: {
  caseId: string | null;
  snapshot: ReceiptSnapshot;
}): Promise<StoredReceipt> {
  const token = await getAccessToken();
  if (token && isSupabaseConfigured) {
    const res = await apiFetch<{
      id: string;
      shareToken: string;
      shareUrl: string;
      serialNo: string;
      stage: ReceiptSnapshot['stage'];
      expiresAt: string;
      createdAt: string;
    }>('/api/receipts', {
      method: 'POST',
      body: JSON.stringify({
        caseId: /^[0-9a-f-]{36}$/i.test(params.caseId || '') ? params.caseId : null,
        serialNo: params.snapshot.serialNo,
        stage: params.snapshot.stage,
        studentLabel: params.snapshot.studentLabel,
        unitLabel: params.snapshot.unitLabel,
        snapshot: params.snapshot,
      }),
    });
    return {
      id: res.id,
      caseId: params.caseId,
      shareToken: res.shareToken,
      shareUrl: res.shareUrl,
      serialNo: res.serialNo,
      stage: res.stage,
      snapshot: params.snapshot,
      studentChecks: {},
      shareEnabled: true,
      expiresAt: res.expiresAt,
      createdAt: res.createdAt,
    };
  }

  // Local fallback share token (stores in localStorage for same-origin preview)
  const shareToken = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
  const stored: StoredReceipt = {
    id: `rc_${Date.now()}`,
    caseId: params.caseId,
    shareToken,
    shareUrl: `${window.location.origin}/r/${shareToken}`,
    serialNo: params.snapshot.serialNo,
    stage: params.snapshot.stage,
    snapshot: params.snapshot,
    studentChecks: {},
    shareEnabled: true,
    expiresAt: new Date(Date.now() + 30 * 86400_000).toISOString(),
    createdAt: new Date().toISOString(),
  };
  try {
    const list = JSON.parse(localStorage.getItem(LOCAL_RECEIPTS_KEY) || '[]') as StoredReceipt[];
    list.unshift(stored);
    localStorage.setItem(LOCAL_RECEIPTS_KEY, JSON.stringify(list.slice(0, 50)));
  } catch {
    // ignore
  }
  return stored;
}

export async function fetchPublicReceipt(token: string): Promise<{
  serialNo: string;
  stage: ReceiptSnapshot['stage'];
  snapshot: ReceiptSnapshot;
  studentChecks: Record<string, boolean>;
  expiresAt: string;
} | null> {
  // Check local preview receipts first
  try {
    const list = JSON.parse(localStorage.getItem(LOCAL_RECEIPTS_KEY) || '[]') as StoredReceipt[];
    const local = list.find((r) => r.shareToken === token);
    if (local) {
      return {
        serialNo: local.serialNo,
        stage: local.stage,
        snapshot: local.snapshot,
        studentChecks: local.studentChecks || {},
        expiresAt: local.expiresAt,
      };
    }
  } catch {
    // ignore
  }
  try {
    return await apiFetch(`/api/public/receipts/${encodeURIComponent(token)}`);
  } catch {
    return null;
  }
}

export async function updatePublicReceiptChecks(token: string, checks: Record<string, boolean>): Promise<void> {
  try {
    const list = JSON.parse(localStorage.getItem(LOCAL_RECEIPTS_KEY) || '[]') as StoredReceipt[];
    const idx = list.findIndex((r) => r.shareToken === token);
    if (idx >= 0) {
      list[idx].studentChecks = checks;
      localStorage.setItem(LOCAL_RECEIPTS_KEY, JSON.stringify(list));
      return;
    }
  } catch {
    // ignore
  }
  await apiFetch(`/api/public/receipts/${encodeURIComponent(token)}`, {
    method: 'PATCH',
    body: JSON.stringify({ checks }),
  });
}

export async function uploadShortTermPhoto(params: {
  caseId: string | null;
  slot: 'scan' | 'express';
  base64: string;
  mimeType: string;
  retentionDays: number;
}): Promise<{ id: string; expiresAt: string } | null> {
  const token = await getAccessToken();
  if (!token || !isSupabaseConfigured) return null;
  return apiFetch<{ id: string; expiresAt: string }>('/api/photos', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function deleteShortTermPhoto(photoId: string): Promise<void> {
  const token = await getAccessToken();
  if (!token || !isSupabaseConfigured) return;
  await apiFetch(`/api/photos/${encodeURIComponent(photoId)}`, { method: 'DELETE' });
}

export async function savePersonalApiKey(params: {
  provider: 'anthropic' | 'gemini';
  apiKey: string;
  modelOverride?: string;
  testBeforeSave?: boolean;
}): Promise<{ ok: boolean; keyMask: string }> {
  return apiFetch('/api/settings/personal-key', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function deletePersonalApiKey(provider: 'anthropic' | 'gemini'): Promise<void> {
  await apiFetch(`/api/settings/personal-key/${provider}`, { method: 'DELETE' });
}

export async function savePhotoRetentionDays(photoRetentionDays: number): Promise<void> {
  await apiFetch('/api/settings/retention', {
    method: 'PUT',
    body: JSON.stringify({ photoRetentionDays }),
  });
}
