import type {
  AccountAccessState,
  AiProviderStatus,
  AiResponseMeta,
  MemberSummary,
  DiagnosticQuestion,
  ExamBox,
  ExpressResult,
  ReadProblemResult,
  FeedbackResult,
  ReceiptSnapshot,
  ReconstructedItem,
  ScanResult,
  StoredReceipt,
  StudentCase,
  TeacherPreferences,
  VariantDifficulty,
  VariantResponseKind,
} from '../types/domain.ts';
import { getAccessToken, getSupabase, isSupabaseConfigured } from './supabase.ts';
import { verifyCalculationExpr } from './math.ts';
import { gateFigure } from './figure/gate.ts';
import { figureRevealsAnswer } from './figure/variantFigureGuard.ts';
import { computeReviewReasons } from './reviewQueue.ts';
import { pointsForNewItem } from './variant.ts';
import { clientAiTimeoutMs } from './aiFeatureProfiles.ts';
import type { LiveItemKey, ReceiptAnswerKey, ReceiptSibling } from './live/protocol.ts';
import type { PublicAtiInfo } from './atiApi.ts';
import type { FigureSpec } from './figure/spec.ts';

const LOCAL_CASES_KEY = 'baeum_receipt_cases_v1';
const LOCAL_CACHE_OWNER_KEY = 'baeum_receipt_cache_owner_v1';
const LOCAL_RECEIPTS_KEY = 'baeum_receipt_receipts_v1';
const LOCAL_SERIAL_KEY = 'baeum_receipt_serial_v1';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A figure is kept only when it passes the gate here too (the server checked it already). */
function gatedFigureOrNull(raw: unknown): FigureSpec | null {
  if (!raw || typeof raw !== 'object') return null;
  try {
    const gated = gateFigure(raw);
    return gated.ok ? gated.spec : null;
  } catch {
    return null;
  }
}

/** What AI read from a photo, as the server sends it (`sourceProblem`). Null when it read nothing. */
export function parseSourceProblem(raw: unknown): ReadProblemResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const text = typeof r.text === 'string' ? r.text.trim().slice(0, 6_000) : '';
  const figure = gatedFigureOrNull(r.figure);
  const figureText = typeof r.figureText === 'string' ? r.figureText.trim().slice(0, 1_000) : '';
  if (!text && !figure && !figureText) return null;
  const note = typeof r.figureNote === 'string' && r.figureNote.trim() ? r.figureNote.trim().slice(0, 300) : '';
  return { text, figure, figureText, ...(note ? { figureNote: note } : {}) };
}

/** (가)(나) conditions or a <보기>: 1~5 non-empty entries, or nothing. */
export function parseExamBox(raw: unknown): ExamBox | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const kind = r.kind === 'statements' ? 'statements' : r.kind === 'conditions' ? 'conditions' : null;
  const items = Array.isArray(r.items)
    ? r.items.map((x) => (typeof x === 'string' ? x.trim().slice(0, 500) : '')).filter(Boolean).slice(0, 5)
    : [];
  return kind && items.length ? { kind, items } : null;
}

/** The server's note that a figure was expected but did not pass the check. Gone once a figure is kept. */
function parseFigureRepair(raw: unknown, figure: FigureSpec | null): ReconstructedItem['figureRepair'] {
  if (figure || !raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const errors = Array.isArray(r.errors) ? r.errors.map((e) => String(e).slice(0, 300)).filter(Boolean).slice(0, 8) : [];
  return { errors, ...(r.failed && typeof r.failed === 'object' ? { failed: r.failed } : {}) };
}

const SHORT_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const SHORT_CODE_RE = /^(?=.*[2-9])[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/i;
const LEGACY_RECEIPT_TOKEN_RE = /^[a-f0-9]{32}$/i;

function normalizeClientReceiptToken(raw: string): string {
  const cleaned = String(raw || '').trim();
  if (SHORT_CODE_RE.test(cleaned)) return cleaned.toUpperCase();
  if (LEGACY_RECEIPT_TOKEN_RE.test(cleaned)) return cleaned.toLowerCase();
  return cleaned;
}

function generateClientShortCode(): string {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const bytes = crypto.getRandomValues(new Uint8Array(6));
    let code = '';
    for (let i = 0; i < 6; i += 1) code += SHORT_CODE_ALPHABET[bytes[i] & 31];
    if (SHORT_CODE_RE.test(code)) return code;
  }
  const bytes = crypto.getRandomValues(new Uint8Array(5));
  let tail = '';
  for (let i = 0; i < 5; i += 1) tail += SHORT_CODE_ALPHABET[bytes[i] & 31];
  return `7${tail}`;
}

export class ApiHttpError extends Error {
  override readonly name = 'ApiHttpError';
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export class PersonalKeyRequiredClientError extends Error {
  override readonly name = 'PersonalKeyRequiredClientError';
  constructor(
    message: string,
    readonly tiersAttempted: string[],
  ) {
    super(message);
  }
}

export function clearLocalStudentCache(): void {
  try {
    localStorage.removeItem(LOCAL_CASES_KEY);
    localStorage.removeItem(LOCAL_CACHE_OWNER_KEY);
    localStorage.removeItem(LOCAL_RECEIPTS_KEY);
    localStorage.removeItem(LOCAL_SERIAL_KEY);
  } catch {
    // ignore storage errors
  }
}

/**
 * "개인 키로 연결" accounts: when the server answered from the shared pool because the personal key failed,
 * tell the app shell (App listens for `baeum:ai-notice` and shows a toast).
 */
function notifyAiFallback(data: Record<string, unknown>): void {
  const meta = data?.meta as { personalKeyFailed?: unknown } | undefined;
  if (meta?.personalKeyFailed !== true || typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent('baeum:ai-notice', {
      detail: {
        kind: 'personal-key-fallback',
        message: '개인 API 키 오류로 공용 AI를 사용했어요. 설정에서 키를 확인해 주세요.',
      },
    }),
  );
}

async function apiFetch<T>(
  path: string,
  init: RequestInit = {},
  options?: { timeoutMs?: number },
): Promise<T> {
  const token = await getAccessToken();
  const headers = new Headers(init.headers || {});
  if (!headers.has('Content-Type') && init.body) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) headers.set('Authorization', `Bearer ${token}`);

  const timeoutMs = options?.timeoutMs;
  const controller = timeoutMs && timeoutMs > 0 ? new AbortController() : null;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  if (controller && timeoutMs) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      headers,
      signal: controller ? controller.signal : init.signal,
    });
  } catch (err) {
    if (timedOut || (err instanceof DOMException && err.name === 'AbortError')) {
      throw new ApiHttpError(
        'AI 응답이 예상보다 오래 걸려 요청을 멈췄습니다. 다시 시도하거나 [AI 없이 기본 질문 보기]를 이용해 주세요.',
        504,
      );
    }
    throw new Error('서버와 연결이 끊어졌습니다. 네트워크 상태를 확인하고 다시 시도해 주세요.');
  } finally {
    if (timer) clearTimeout(timer);
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    if (res.status === 402 && data.code === 'PERSONAL_KEY_REQUIRED') {
      throw new PersonalKeyRequiredClientError(
        String(data.error || '개인 API 키가 필요합니다.'),
        Array.isArray(data.tiersAttempted) ? data.tiersAttempted.map(String) : [],
      );
    }
    const serverError = data.error != null ? String(data.error).trim() : '';
    if (!serverError && (res.status === 502 || res.status === 504)) {
      throw new ApiHttpError(
        'AI 서버 응답 시간이 초과되었거나 일시적인 연결 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.',
        res.status,
      );
    }
    throw new ApiHttpError(serverError || `요청 실패 (${res.status})`, res.status);
  }
  notifyAiFallback(data);
  return data as T;
}

export async function fetchAiStatus(): Promise<AiProviderStatus> {
  const fallback: AiProviderStatus = {
    mode: 'local-offline',
    authState: 'signed_out',
    tier1Claude: { configured: false, available: false, model: 'claude-opus-5-5' },
    tier2Vertex: {
      configured: false,
      available: false,
      model: 'gemini-4-neon',
      thinkingLevel: 'XHIGH',
      fallbackModel: 'gemini-4-hydrogen',
    },
    tier3PersonalKey: { anthropicSaved: false, anthropicMask: null, geminiSaved: false, geminiMask: null },
    teacherDailyUsed: 0,
    teacherDailyLimit: 0,
    activeTier: 0,
    photoRetentionDays: 14,
  };
  const token = await getAccessToken();
  if (!token) return fallback;
  try {
    const status = await apiFetch<AiProviderStatus>('/api/ai/status');
    return { ...status, authState: 'authorized' };
  } catch (err) {
    if (err instanceof ApiHttpError && (err.status === 401 || err.status === 403)) {
      const accessState = await fetchAccessState().catch(() => undefined);
      return { ...fallback, authState: 'unauthorized', accessState };
    }
    return { ...fallback, authState: 'network_error' };
  }
}

/** The signed-in account's own approval state; undefined when it cannot be determined. */
export async function fetchAccessState(): Promise<AccountAccessState | undefined> {
  const res = await apiFetch<{ state?: string }>('/api/access/status');
  const s = res.state;
  return s === 'approved' || s === 'pending' || s === 'rejected' || s === 'unconfirmed' ? s : undefined;
}

/** Master only: every confirmed sign-up with its approval state, pending first. */
export async function fetchMembers(): Promise<{ members: MemberSummary[]; pendingCount: number; unconfirmedCount: number }> {
  const res = await apiFetch<{ members?: MemberSummary[]; pendingCount?: number; unconfirmedCount?: number }>(
    '/api/admin/members',
  );
  const members = Array.isArray(res.members) ? res.members : [];
  return {
    members,
    pendingCount: typeof res.pendingCount === 'number' ? res.pendingCount : members.filter((m) => m.state === 'pending').length,
    unconfirmedCount: typeof res.unconfirmedCount === 'number' ? res.unconfirmedCount : 0,
  };
}

/** Master only: approve a sign-up, or reject / revoke it. Returns the member's new summary. */
export async function decideMember(id: string, action: 'approve' | 'reject'): Promise<MemberSummary | null> {
  if (!UUID_RE.test(id)) throw new Error('잘못된 회원 ID입니다.');
  const res = await apiFetch<{ member?: MemberSummary | null }>(
    `/api/admin/members/${encodeURIComponent(id)}/${action}`,
    { method: 'POST' },
  );
  return res.member ?? null;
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
  const res = await apiFetch<{ result: Record<string, unknown>; meta: AiResponseMeta }>(
    '/api/ai/scan',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    { timeoutMs: clientAiTimeoutMs('scan') },
  );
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
    sourceProblem: parseSourceProblem(raw.sourceProblem),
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
  const res = await apiFetch<{ result: Record<string, unknown>; meta: AiResponseMeta }>(
    '/api/ai/express',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    { timeoutMs: clientAiTimeoutMs('express') },
  );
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
  normalized.sourceProblem = parseSourceProblem(r.sourceProblem);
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
    { timeoutMs: clientAiTimeoutMs('feedback') },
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
  const res = await apiFetch<{ result: Record<string, unknown>; meta: AiResponseMeta }>(
    '/api/ai/simpler-question',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    { timeoutMs: clientAiTimeoutMs('simpler_question') },
  );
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
  caseId?: string | null;
  unitId?: string | null;
  standardIds?: string[];
  unitLabel: string;
  originalProblem: string;
  diagnosis?: string;
  correctAnswer?: string;
  difficulty: VariantDifficulty;
  responseKind?: VariantResponseKind | 'auto';
  count: number;
  existingSummaries: string[];
  image?: { base64: string; mimeType: string } | null;
  /** The original problem's figure: variants keep its structure, numbers-only variants redraw it. */
  originalFigure?: FigureSpec | null;
  originalFigureText?: string;
  /** 「배점 넣기」 (`ReflectState.includePoints`). Off unless true: the items then come back without 배점. */
  includePoints?: boolean;
}): Promise<{ original: string; items: ReconstructedItem[]; meta: AiResponseMeta }> {
  const res = await apiFetch<{
    result: { original?: string; items?: Array<Record<string, unknown>> };
    meta: AiResponseMeta;
  }>(
    '/api/ai/reconstruct',
    {
      method: 'POST',
      body: JSON.stringify({
        unitLabel: payload.unitLabel,
        originalProblem: payload.originalProblem,
        diagnosis: payload.diagnosis,
        correctAnswer: payload.correctAnswer,
        difficulty: payload.difficulty,
        responseKind: payload.responseKind || 'auto',
        count: payload.count,
        existingSummaries: payload.existingSummaries,
        image: payload.image,
        originalFigure: gatedFigureOrNull(payload.originalFigure),
        originalFigureText: payload.originalFigureText || undefined,
        includePoints: payload.includePoints === true,
      }),
    },
    { timeoutMs: clientAiTimeoutMs('reconstruct') },
  );

  const rawItems = Array.isArray(res.result.items) ? res.result.items : [];
  const drafted: ReconstructedItem[] = rawItems.map((raw, idx) => {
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
    const checkWarning = verifyCalculationExpr(checkExpr, canonical, prompt);

    // Run REAL Atimath gateFigure + figureRevealsAnswer guard (client-side defense-in-depth alongside server guard)
    let checkedFigure: ReconstructedItem['figure'] = null;
    let figureGuardWarning: string | null = raw.figureGuardWarning ? String(raw.figureGuardWarning) : null;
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
    // 배점 only when 「배점 넣기」 was on for this request (the server already left it out otherwise).
    const points = pointsForNewItem(payload.includePoints, payload.difficulty, raw.points);
    return {
      id: crypto.randomUUID(),
      title: String(raw.title || `재구성 문항 ${idx + 1}`),
      conceptTag: String(raw.conceptTag || payload.unitLabel),
      difficulty:
        raw.difficulty === 'numbers' || raw.difficulty === 'same' || raw.difficulty === 'similar' || raw.difficulty === 'harder'
          ? raw.difficulty
          : payload.difficulty,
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
      box: parseExamBox(raw.box),
      ...(points ? { points } : {}),
      figureRepair: parseFigureRepair(raw.figureRepair, checkedFigure),
      providerTier: res.meta.tier,
      modelUsed: res.meta.model,
      createdAt: new Date().toISOString(),
    };
  });

  // A figure that was expected but did not pass the check is asked for once more, with the checker's reasons
  // (two at a time). What still fails keeps `figureRepair` so the teacher can try again or draw it.
  const items = await redrawMissingFigures(drafted, {
    caseId: payload.caseId ?? null,
    unitLabel: payload.unitLabel,
    originalFigure: gatedFigureOrNull(payload.originalFigure),
  });

  // Persist reconstructed items to Supabase Postgres when authenticated
  const sb = getSupabase();
  if (sb && items.length > 0) {
    const { data: sess } = await sb.auth.getSession();
    const uid = sess.session?.user?.id;
    if (uid) {
      const validCaseId = payload.caseId && UUID_RE.test(payload.caseId) ? payload.caseId : null;
      const rowsToInsert = items.map((it) => ({
        id: it.id,
        case_id: validCaseId,
        teacher_id: uid,
        unit_id: payload.unitId || null,
        standard_ids: payload.standardIds || [],
        // The log table predates 'numbers' (its check allows same/similar/harder); the item itself keeps the kind.
        difficulty: it.difficulty === 'numbers' ? 'same' : it.difficulty,
        response_kind: it.responseKind,
        original_problem: it.originalProblem,
        item_payload: it,
        provider_tier: it.providerTier ?? res.meta.tier,
        model_used: it.modelUsed || res.meta.model,
      }));
      const { error: recErr } = await sb.from('reconstructed_items').insert(rowsToInsert);
      if (recErr && validCaseId) {
        // Retry with case_id: null if case row has not synced yet (avoids composite FK failure dropping batch)
        const { error: retryErr } = await sb
          .from('reconstructed_items')
          .insert(rowsToInsert.map((row) => ({ ...row, case_id: null })));
        if (retryErr) console.error('persist_reconstructed_items_failed', retryErr.message);
      } else if (recErr) {
        console.error('persist_reconstructed_items_failed', recErr.message);
      }
    }
  }

  return {
    original: String(res.result.original || payload.originalProblem),
    items,
    meta: res.meta,
  };
}

/** The parts of a variant the figure is drawn for (the answer only goes to the server's leak check). */
type RedrawSource = Pick<ReconstructedItem, 'prompt' | 'box' | 'choices' | 'answer' | 'figureText' | 'difficulty' | 'responseKind'> & {
  figureRepair?: ReconstructedItem['figureRepair'];
};

/**
 * Asks AI to draw a variant's figure again (「그림 다시 그리기」): with the original figure to follow, the figure
 * that failed and the checker's reasons. The result passed the gate and the answer-leak guard on the server.
 */
export async function callRedrawFigureAi(params: {
  caseId?: string | null;
  unitLabel: string;
  item: RedrawSource;
  originalFigure?: FigureSpec | null;
}): Promise<{ figure: FigureSpec | null; note: string; meta?: AiResponseMeta }> {
  const { item } = params;
  const res = await apiFetch<{ result: { figure?: unknown; note?: unknown }; meta: AiResponseMeta }>(
    '/api/ai/redraw-figure',
    {
      method: 'POST',
      body: JSON.stringify({
        unitLabel: params.unitLabel,
        difficulty: item.difficulty,
        prompt: item.prompt,
        box: item.box ?? null,
        choices: item.responseKind === 'multiple-choice' ? (item.choices ?? []) : [],
        answer: item.answer,
        figureText: item.figureText || '',
        originalFigure: gatedFigureOrNull(params.originalFigure),
        failed: item.figureRepair?.failed ?? null,
        errors: item.figureRepair?.errors ?? [],
      }),
    },
    { timeoutMs: clientAiTimeoutMs('reconstruct') },
  );
  const figure = gatedFigureOrNull(res.result?.figure);
  const note = typeof res.result?.note === 'string' ? res.result.note.slice(0, 300) : '';
  return { figure, note: figure ? '' : note || '그림을 그리지 못했어요. 그림 편집으로 직접 고쳐 주세요.', meta: res.meta };
}

async function redrawMissingFigures(
  items: ReconstructedItem[],
  ctx: { caseId: string | null; unitLabel: string; originalFigure: FigureSpec | null },
): Promise<ReconstructedItem[]> {
  const out = [...items];
  const todo = out.map((it, i) => (it.figureRepair && !it.figure ? i : -1)).filter((i) => i >= 0);
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const i = todo[next++];
      try {
        const { figure, note } = await callRedrawFigureAi({ caseId: ctx.caseId, unitLabel: ctx.unitLabel, item: out[i], originalFigure: ctx.originalFigure });
        out[i] = figure
          ? { ...out[i], figure, figureRepair: null, figureGuardWarning: null }
          : { ...out[i], figureRepair: { errors: [note, ...(out[i].figureRepair?.errors ?? [])].slice(0, 8), failed: out[i].figureRepair?.failed } };
      } catch {
        // AI busy or out of quota: the item stays with its note; the teacher can press 「그림 다시 그리기」.
      }
    }
  };
  await Promise.all([worker(), worker()]);
  return out;
}

/**
 * A photo kept on the server (POST /api/photos), for a case opened again: the browser only held it in memory.
 * Null when it is gone (deleted, or past its retention days). Throws when it cannot tell (offline, signed out).
 */
export async function fetchShortTermPhoto(photoId: string): Promise<{ base64: string; mimeType: string; dataUrl: string; expiresAt: string | null } | null> {
  if (!UUID_RE.test(photoId)) return null;
  const token = await getAccessToken();
  if (!token) throw new Error('signed out');
  const res = await fetch(`/api/photos/${encodeURIComponent(photoId)}`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
  if (res.status === 404 || res.status === 410) return null;
  if (!res.ok) throw new Error(`photo ${res.status}`);
  const mimeType = (res.headers.get('Content-Type') || 'image/jpeg').split(';')[0].trim();
  if (!/^image\/(jpeg|png|webp)$/.test(mimeType)) return null;
  const bytes = new Uint8Array(await res.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const base64 = btoa(binary);
  return { base64, mimeType, dataUrl: `data:${mimeType};base64,${base64}`, expiresAt: res.headers.get('X-Photo-Expires-At') };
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

function readLocalCases(expectedOwnerUid?: string | null): StudentCase[] {
  try {
    if (expectedOwnerUid) {
      const owner = localStorage.getItem(LOCAL_CACHE_OWNER_KEY);
      if (owner && owner !== expectedOwnerUid) {
        clearLocalStudentCache();
        return [];
      }
    }
    const raw = localStorage.getItem(LOCAL_CASES_KEY);
    return raw ? (JSON.parse(raw) as StudentCase[]) : [];
  } catch {
    return [];
  }
}

function writeLocalCases(list: StudentCase[], ownerUid?: string | null): void {
  try {
    if (ownerUid) localStorage.setItem(LOCAL_CACHE_OWNER_KEY, ownerUid);
    // Cap local cache size on shared classroom devices
    localStorage.setItem(LOCAL_CASES_KEY, JSON.stringify(list.slice(0, 40)));
  } catch {
    // ignore quota error
  }
}

export async function loadCases(): Promise<StudentCase[]> {
  const sb = getSupabase();
  if (sb) {
    const { data: sess } = await sb.auth.getSession();
    if (sess.session?.user) {
      const uid = sess.session.user.id;
      const local = readLocalCases(uid);
      localStorage.setItem(LOCAL_CACHE_OWNER_KEY, uid);
      const { data: rows, error } = await sb
        .from('cases')
        .select('*, case_followups(*)')
        .eq('archived', false)
        .order('updated_at', { ascending: false })
        .limit(100);
      if (error) {
        console.error('load_cases_remote_failed', error.message);
        return local;
      }
      if (rows) {
        const remoteCases: StudentCase[] = rows.map((r: Record<string, unknown>) => ({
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
          archived: Boolean(r.archived),
          createdAt: String(r.created_at),
          updatedAt: String(r.updated_at),
        }));

        // Merge same-owner local-only or newer unsynced cases rather than discarding them
        const mergedMap = new Map<string, StudentCase>();
        for (const rc of remoteCases) mergedMap.set(rc.id, rc);
        for (const lc of local) {
          const existing = mergedMap.get(lc.id);
          if (!existing || new Date(lc.updatedAt).getTime() > new Date(existing.updatedAt).getTime()) {
            mergedMap.set(lc.id, lc);
          }
        }
        return Array.from(mergedMap.values()).sort(
          (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
        );
      }
    }
  }
  return readLocalCases();
}

export async function saveCaseRecord(c: StudentCase): Promise<StudentCase> {
  const normalizedId = UUID_RE.test(c.id) ? c.id : crypto.randomUUID();
  const normalizedFollowups = (c.followups || []).map((f) => ({
    ...f,
    id: UUID_RE.test(f.id) ? f.id : crypto.randomUUID(),
    caseId: normalizedId,
  }));
  const updated: StudentCase = {
    ...c,
    id: normalizedId,
    followups: normalizedFollowups,
    updatedAt: new Date().toISOString(),
  };

  let ownerUid: string | null = null;
  try {
    // Sync to Supabase Postgres FIRST so final IDs and followups are consistent before caching locally
    const sb = getSupabase();
    if (sb) {
      const { data: sess } = await sb.auth.getSession();
      if (sess.session?.user) {
        ownerUid = sess.session.user.id;
        const reasons = computeReviewReasons(updated);
        const hasUnconfirmedSupport = reasons.some((r) => r.code === 'support_unconfirmed');
        const payload = {
          id: updated.id,
          teacher_id: ownerUid,
          title: updated.title,
          student_label: updated.studentLabel,
          school_level: updated.schoolLevel,
          unit_id: updated.unitId,
          standard_ids: updated.standardIds,
          type_refs: updated.typeRefs,
          current_stage: updated.currentStage,
          evidence_version: updated.evidenceVersion,
          source_confirmed: updated.sourceConfirmed,
          has_unconfirmed_support: hasUnconfirmedSupport,
          stale_stages: updated.staleStages,
          archived: Boolean(updated.archived),
          scan_state: updated.scan,
          express_state: updated.express,
          feedback_state: updated.feedback,
          reflect_state: updated.reflect,
        };
        const { data, error } = await sb.from('cases').upsert(payload).select('id').single();
        if (error) {
          console.error('save_case_remote_failed', error.message);
          throw new Error(`사례 DB 저장 실패: ${error.message}`);
        }
        if (data?.id) updated.id = data.id;

        if (updated.followups.length > 0) {
          const { error: fErr } = await sb.from('case_followups').upsert(
            updated.followups.map((f) => ({
              id: f.id,
              case_id: updated.id,
              teacher_id: ownerUid,
              checkpoint: f.checkpoint,
              due_at: f.dueAt,
              completed_at: f.completedAt,
              prompt_text: f.promptText,
              student_response: f.studentResponse,
              support_level: f.supportLevel,
              observation_status: f.observationStatus,
              teacher_note: f.teacherNote,
            })),
          );
          if (fErr) {
            console.error('save_followups_remote_failed', fErr.message);
            throw new Error(`재확인 기록 DB 저장 실패: ${fErr.message}`);
          }
        }
      }
    }
  } finally {
    // Always preserve teacher edits locally even if remote sync fails transiently (R5)
    const existing = readLocalCases(ownerUid).filter((x) => x.id !== c.id && x.id !== updated.id);
    existing.unshift(updated);
    writeLocalCases(existing, ownerUid);
  }
  return updated;
}

export async function deleteCaseRecord(id: string): Promise<void> {
  writeLocalCases(readLocalCases().filter((x) => x.id !== id));
  const sb = getSupabase();
  if (sb && UUID_RE.test(id)) {
    const { data: sess } = await sb.auth.getSession();
    if (sess.session?.user) {
      const { error } = await sb.from('cases').delete().eq('id', id);
      if (error) {
        console.error('delete_case_remote_failed', error.message);
        throw new Error(`서버 사례 삭제 실패: ${error.message}`);
      }
    }
  }
}

/** Live solution pad options chosen at issuance (memo pad + co-writing, answer reveal, server-only answer key). */
export interface IssueReceiptLiveOptions {
  memoEnabled: boolean;
  revealAnswers: boolean;
  answerKey: ReceiptAnswerKey | null;
  /**
   * 「ATIMATH 탐구로 풀기」: also make this receipt's problems a slide in the student's ATIMATH run. The server
   * turns the memo pad on with it (ATIMATH ink and submissions land in the pad) and ignores it when the teacher
   * has not linked ATIMATH (`fetchAtiSettings().enabled`) or the receipt has nothing to solve.
   */
  atiEnabled?: boolean;
}

/** How making the ATIMATH slide went at issuance. `failed` is retried when the student presses the ati button. */
export interface IssuedAtiStatus {
  status: 'ready' | 'failed';
  /** `consent` · `no_account` · `not_ready` → the teacher should open 설정 › ATIMATH 연동; `unavailable` → try later. */
  reason?: string;
  message?: string;
}

/** What a student's receipt page needs to open its live pads. Absent when the pad is off for the receipt. */
export interface PublicReceiptLiveInfo {
  items: LiveItemKey[];
  /** Direct Worker WebSocket URL (re.atimath.app goes through Vercel, which does not pass WebSockets). */
  wsUrl: string;
  revealAnswers: boolean;
  /** Notes shared with the same student's other receipts (case notes). */
  shared?: boolean;
}

export async function issueShareableReceipt(params: {
  caseId: string | null;
  snapshot: ReceiptSnapshot;
  live?: IssueReceiptLiveOptions;
}): Promise<StoredReceipt> {
  const token = await getAccessToken();
  if (token && isSupabaseConfigured) {
    const res = await apiFetch<{
      id: string;
      shareToken: string;
      shareUrl: string;
      serialNo: string;
      stage: ReceiptSnapshot['stage'];
      snapshot?: ReceiptSnapshot;
      expiresAt: string;
      createdAt: string;
      ati?: IssuedAtiStatus;
    }>('/api/receipts', {
      method: 'POST',
      body: JSON.stringify({
        caseId: params.caseId && UUID_RE.test(params.caseId) ? params.caseId : null,
        stage: params.snapshot.stage,
        studentLabel: params.snapshot.studentLabel,
        unitLabel: params.snapshot.unitLabel,
        snapshot: params.snapshot,
        ...(params.live
          ? {
              memoEnabled: params.live.memoEnabled,
              revealAnswers: params.live.revealAnswers,
              answerKey: params.live.answerKey,
              ...(params.live.atiEnabled ? { atiEnabled: true } : {}),
            }
          : {}),
      }),
    });
    return {
      id: res.id,
      caseId: params.caseId,
      shareToken: res.shareToken,
      shareUrl: res.shareUrl,
      serialNo: res.serialNo,
      stage: res.stage,
      snapshot: res.snapshot || { ...params.snapshot, serialNo: res.serialNo },
      studentChecks: {},
      shareEnabled: true,
      expiresAt: res.expiresAt,
      createdAt: res.createdAt,
      ...(res.ati ? { ati: res.ati } : {}),
    };
  }

  // Local fallback short code (Atimath-style 6-char unambiguous code with at least one digit)
  const shareToken = generateClientShortCode();
  const stored: StoredReceipt = {
    id: crypto.randomUUID(),
    caseId: params.caseId,
    shareToken,
    shareUrl: `${window.location.origin}/${shareToken}`,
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
    localStorage.setItem(LOCAL_RECEIPTS_KEY, JSON.stringify(list.slice(0, 30)));
  } catch {
    // ignore
  }
  return stored;
}

export async function revokeShareableReceipt(receiptId: string): Promise<void> {
  try {
    const list = JSON.parse(localStorage.getItem(LOCAL_RECEIPTS_KEY) || '[]') as StoredReceipt[];
    localStorage.setItem(
      LOCAL_RECEIPTS_KEY,
      JSON.stringify(list.map((r) => (r.id === receiptId ? { ...r, shareEnabled: false } : r))),
    );
  } catch {
    // ignore
  }
  const token = await getAccessToken();
  if (token && isSupabaseConfigured && UUID_RE.test(receiptId)) {
    await apiFetch(`/api/receipts/${encodeURIComponent(receiptId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ shareEnabled: false }),
    });
  }
}

export async function fetchPublicReceipt(token: string): Promise<{
  serialNo: string;
  stage: ReceiptSnapshot['stage'];
  snapshot: ReceiptSnapshot;
  studentChecks: Record<string, boolean>;
  expiresAt: string;
  live?: PublicReceiptLiveInfo;
  /** Same student's shared receipts for the stage tabs (S→E→F→R), current one included. */
  siblings?: ReceiptSibling[];
  /** Present when this receipt has an ati button (ATIMATH 탐구 link): which problems, and whether the slide exists yet. */
  ati?: PublicAtiInfo;
} | null> {
  const normToken = normalizeClientReceiptToken(token);
  // Check local preview receipts first (honoring shareEnabled & expiresAt)
  try {
    const list = JSON.parse(localStorage.getItem(LOCAL_RECEIPTS_KEY) || '[]') as StoredReceipt[];
    const local = list.find(
      (r) =>
        normalizeClientReceiptToken(r.shareToken) === normToken &&
        r.shareEnabled !== false &&
        new Date(r.expiresAt).getTime() > Date.now(),
    );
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
    return await apiFetch(`/api/public/receipts/${encodeURIComponent(normToken)}`);
  } catch {
    return null;
  }
}

export async function updatePublicReceiptChecks(token: string, checks: Record<string, boolean>): Promise<void> {
  const normToken = normalizeClientReceiptToken(token);
  try {
    const list = JSON.parse(localStorage.getItem(LOCAL_RECEIPTS_KEY) || '[]') as StoredReceipt[];
    const idx = list.findIndex((r) => normalizeClientReceiptToken(r.shareToken) === normToken);
    if (idx >= 0) {
      list[idx].studentChecks = checks;
      localStorage.setItem(LOCAL_RECEIPTS_KEY, JSON.stringify(list));
      return;
    }
  } catch {
    // ignore
  }
  await apiFetch(`/api/public/receipts/${encodeURIComponent(normToken)}`, {
    method: 'PATCH',
    body: JSON.stringify({ checks }),
  });
}

export async function uploadShortTermPhoto(params: {
  caseId: string | null;
  slot: 'scan' | 'express';
  base64: string;
  mimeType: string;
}): Promise<{ id: string; expiresAt: string } | null> {
  const token = await getAccessToken();
  if (!token || !isSupabaseConfigured) return null;
  return apiFetch<{ id: string; expiresAt: string }>('/api/photos', {
    method: 'POST',
    body: JSON.stringify({
      caseId: params.caseId && UUID_RE.test(params.caseId) ? params.caseId : null,
      slot: params.slot,
      base64: params.base64,
    }),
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

export async function saveTeacherPreferences(
  patch: Partial<TeacherPreferences>,
): Promise<{ ok: boolean; preferences: TeacherPreferences }> {
  return apiFetch('/api/settings/preferences', {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
}
