import type { FigureSpec } from '../lib/figure/spec.ts';
import type { ItemIllustration, PublicItemIllustration } from '../lib/illustration/types.ts';
import type { SheetNote } from '../lib/sheet/types.ts';
export type { ItemIllustration, PublicItemIllustration };

export type SchoolLevel = 'elementary' | 'middle' | 'high';
export type HStepsStage = 'scan' | 'express' | 'feedback' | 'reflect';
export type SupportLevel = 'unselected' | 'independent' | 'hint' | 'worked_example' | 'not_attempted';
export type ObservationStatus = 'demonstrated' | 'partial' | 'needs_check' | 'insufficient_evidence';
export type ScanMark = '' | 'o' | 's' | 'x';
/** `numbers`: the same sentences and situation with only the numbers changed (figures redrawn for the new numbers). */
export type VariantDifficulty = 'numbers' | 'same' | 'similar' | 'harder';
export type VariantResponseKind = 'multiple-choice' | 'math-input' | 'text-input' | 'essay';
export type AiFeature = 'scan' | 'express' | 'feedback' | 'simpler_question' | 'reconstruct';
export type PreferredAiProvider = 'auto' | 'anthropic' | 'gemini';

export interface TeacherPreferences {
  preferredProvider: PreferredAiProvider;
  preferredClaudeModel: string | null;
  preferredGeminiModel: string | null;
  allowFallback: boolean;
  teachingLinkUrl: string;
  teachingLinkLabel: string;
  /** Default for new receipts: show students ○/✕ and the answer right after they submit. */
  revealAnswersDefault?: boolean;
  /** "개인 키로 연결": call the teacher's own API key before the shared Claude/Vertex pool (falls back on failure). */
  personalKeyFirst?: boolean;
}

export interface VariantStrokePoint {
  x: number;
  y: number;
}

export interface VariantStroke {
  id: string;
  tool: 'pen' | 'highlighter' | 'line' | 'rect' | 'diamond' | 'ellipse' | 'arrow' | 'text';
  color: string;
  width: number;
  points: VariantStrokePoint[];
  text?: string;
  fontSize?: number;
  /** Live receipt pads: who drew it (server-stamped; see src/lib/live/protocol.ts). */
  author?: 'student' | 'teacher';
  /** Live receipt pads: pen-down / pen-up time (ms epoch) for stroke-order replay. */
  t0?: number;
  t1?: number;
}

export interface VariantAttemptState {
  value?: string;
  selectedId?: string;
  checked: boolean;
  correct: boolean | null;
  selfVerdict?: 'correct' | 'wrong' | null;
  checkedAt?: string | null;
  strokes: VariantStroke[];
  /**
   * The item printed on the practice pad's paper, frozen with the first stroke (src/lib/sheet). Absent: blank
   * paper, which is also what every pad written on before the sheet keeps.
   */
  sheet?: SheetNote;
  /** Pages of a practice pad that has a sheet. */
  pages?: number;
}

export interface OfficialCourse {
  id: string;
  title: string;
  label: string;
  schoolLevel: SchoolLevel;
  gradeBand: string;
  category: string;
  domains: string[];
  standardCount: number;
}

export interface OfficialStandard {
  id: string;
  text: string;
  courseId: string;
  course: string;
  schoolLevel: SchoolLevel;
  gradeBand: string;
  domain: string;
  contentElementIds: string[];
}

export interface ContentElement {
  id: string;
  label: string;
  category: string;
  gradeBand: string;
  schoolLevel: SchoolLevel;
  domain: string;
}

export interface CurriculumUnit {
  id: string;
  schoolLevel: SchoolLevel;
  gradeCode: string; // "12", "3", "4", "5", "6", "m1", "m2", "m3", or courseId for high
  gradeLabel: string; // "초5-1", "중1", "공통수학1"
  shortGrade: string; // "초5", "중1", "고·공통1"
  semester: string;
  name: string;
  aliases: string[];
  standardIds: string[];
  prereqUnitIds: string[];
  rootQuestion: string;
  domain?: string;
}

export interface BankLadderEntry {
  points: string[];
  levels: Array<{ level: '기초' | '확인' | '발전'; text: string; answer: string }>;
}

export interface StandardLink {
  from: string;
  to: string;
  type: string;
  rationale: string;
  condition: string;
}

export interface CurriculumCoreData {
  version: string;
  counts: {
    courses: number;
    standards: number;
    contentElements: number;
    units: number;
    standardLinks: number;
    typesTotal: number;
    verifiedLinksTotal: number;
  };
  courses: OfficialCourse[];
  standards: OfficialStandard[];
  contentElements: ContentElement[];
  units: CurriculumUnit[];
  standardLinks: StandardLink[];
  bank: Record<string, BankLadderEntry>;
}

export interface LearningTypeLink {
  targetId: string;
  grade: 'direct' | 'background';
  reason: string;
  condition: string;
}

export interface LearningTypeNode {
  id: string;
  label: string;
  schoolLevel: SchoolLevel;
  courseId: string;
  gradeLabel: string;
  unitLabel: string;
  conceptLabel: string;
  core: string;
  ops: string[];
  standardIds: string[];
  prereqs: LearningTypeLink[];
  succs: LearningTypeLink[];
}

export interface LearningTypeShard {
  schoolLevel: SchoolLevel;
  count: number;
  items: LearningTypeNode[];
}

export interface GroundedQuote {
  segmentId: string;
  quote: string;
  status?: ObservationStatus;
  interpretation?: string;
  typeRef?: string;
}

export interface ErrorObservation {
  segmentId: string;
  quote: string;
  label: string;
  reason: string;
  typeRef?: string;
  teacherDecision?: 'pending' | 'accepted' | 'rejected';
}

export interface DiagnosticQuestion {
  id: string;
  unitId: string | null;
  typeRef?: string | null;
  standardIds?: string[];
  kind: string; // "확인 질문" | "기초 문제" | "초점 질문" | "선수 개념 질문" | "한 단계 쉬운 질문" | "교사 질문"
  text: string;
  purpose?: string;
  lookFor?: string[];
  answer: string;
  ifStuck?: string;
  // 배움잇다 도움 조건 + 학생 응답 기록
  studentResponse?: string;
  responseUpdatedAt?: string;
  supportLevel?: SupportLevel;
  observationStatus?: ObservationStatus;
  parentQuestionId?: string;
  simplerDepth?: number;
}

export interface ScanPrereqItem {
  unitId: string | null;
  typeRef?: string | null;
  concept: string;
  why: string;
  grade?: 'direct' | 'background';
}

/** The problem as AI read it from a photo (figure already checked by the server). */
export interface ReadProblemResult {
  text: string;
  figure: FigureSpec | null;
  figureText: string;
  /** Why the figure could not be kept as a drawing (the gate's reason), when AI saw one. */
  figureNote?: string;
}

export interface ScanResult {
  __sample?: boolean;
  /** What AI read from the attached photo; written into the case by src/lib/coreProblem.ts. */
  sourceProblem?: ReadProblemResult | null;
  problemSummary: string;
  steps: string[];
  prereq: ScanPrereqItem[];
  questions: DiagnosticQuestion[];
  scopeNote?: string;
  limitations?: string[];
}

/**
 * A box inside an exam item (수능 style): (가)(나)(다) conditions, or a <보기> with ㄱ·ㄴ·ㄷ statements.
 * Items are written without their marks; the renderer adds (가)… or ㄱ.… in order.
 */
export interface ExamBox {
  kind: 'conditions' | 'statements';
  items: string[];
}
export type ExamPoints = 2 | 3 | 4;

/**
 * The problem a stage works on, beyond its text (`problem`). AI fills these when it reads a photo
 * (see src/lib/coreProblem.ts); the teacher can change any of them at any time.
 */
export interface StageProblemExtras {
  /** The problem's figure as a checked ati-figure/1 spec (read from the photo, or drawn by the teacher). */
  problemFigure?: FigureSpec | null;
  /** Label positions and added labels from the figure editor (FigureView `presentation`). */
  problemFigurePresentation?: unknown;
  /** Words for a figure that cannot be drawn (solids, tables). */
  problemFigureText?: string;
  /** Who wrote `problem`: the teacher, or AI reading a photo ("AI가 읽음 · 확인 전" until confirmed). */
  problemOrigin?: 'teacher' | 'ai';
  problemConfirmed?: boolean;
}

export interface ScanState extends StageProblemExtras {
  problem: string;
  photoId?: string | null;
  result: ScanResult | null;
  selectedIds: string[];
  marks: Record<string, ScanMark>;
  customQuestions: string[];
  basicMode: boolean;
}

export interface ExpressResult {
  __sample?: boolean;
  /** The problem as AI read it from the solution photo (used when S has no problem). */
  sourceProblem?: ReadProblemResult | null;
  problemUnitId: string | null;
  transcript: string;
  transcriptConfirmed?: boolean;
  workType: '풀이 있음' | '답만 씀' | '빈칸' | '';
  result: '정답' | '부분 정답' | '오답';
  errorType: string;
  studentAnswer: string;
  correctAnswer: string;
  diagnosis: string; // 1. 왜 틀렸지? (교사용 가설)
  rootUnitId: string | null; // 2. 전에 무엇을 배웠지?
  rootTypeRef?: string | null;
  rootConcept: string;
  remedy: string; // 3. 무엇을 보완할까?
  focus: string;
  analysis: string; // 영수증 한마디 (학생용)
  strength: string;
  // 배움잇다 근거 인용
  understandingEvidence: GroundedQuote[];
  errorObservations: ErrorObservation[];
  questions: DiagnosticQuestion[];
  basicItem?: { text: string; answer: string } | null;
}

export interface ExpressState extends StageProblemExtras {
  problem: string;
  memo: string;
  photoId?: string | null;
  result: ExpressResult | null;
  selectedIds: string[];
  customQuestions: string[];
  manualMode: boolean;
  includeBasicItem: boolean;
}

export interface StrategyItem {
  name: string;
  how: string;
}

export interface FeedbackResult {
  __sample?: boolean;
  strategies: StrategyItem[];
  usedScanSignals?: boolean;
}

export interface FeedbackState {
  result: FeedbackResult | null;
  teacherMessage: string;
}

export interface ReconstructedChoice {
  id: string;
  text: string;
}

export interface ReconstructedAnswer {
  choiceId?: string;
  canonical: string;
  acceptable?: string[];
}

export interface ReconstructedItem {
  id: string;
  __sample?: boolean;
  title: string;
  conceptTag: string;
  difficulty: VariantDifficulty;
  responseKind: VariantResponseKind;
  originalProblem: string;
  prompt: string;
  choices?: ReconstructedChoice[];
  answer: ReconstructedAnswer;
  hint: string;
  explanation: string;
  analysis: {
    strategy: string;
    commonMistake: string;
  };
  solutionSteps: string[];
  keptCondition?: string;
  checkExpr?: string;
  checkWarning?: string;
  figureText?: string;
  figure?: FigureSpec | null;
  /** Generated CSAT-style monochrome textbook illustration (when the situation cannot be drawn as ati-figure/1). */
  illustration?: ItemIllustration | null;
  figureGuardWarning?: string | null;
  needsRecheck?: boolean;
  attempt?: VariantAttemptState;
  providerTier?: 1 | 2 | 3 | 0;
  modelUsed?: string;
  createdAt?: string;
  /** (가)(나) conditions or a <보기>, shown in a box between the stem and the figure. */
  box?: ExamBox | null;
  /** 배점 shown as [3점]. Left out when the item has none, which is the default (see `ReflectState.includePoints`). */
  points?: ExamPoints;
  /** Label positions and added labels from the figure editor. */
  figurePresentation?: unknown;
  /**
   * Set by the server when a figure was expected but did not pass the check (errors in Korean). The client asks
   * for the figure again once (src/lib/api.ts) and clears this when it succeeds.
   */
  figureRepair?: { errors: string[]; failed?: unknown } | null;
}

export interface ReflectState {
  originalProblem: string;
  /** The original problem's figure (copied from the core problem), sent along so variants keep its structure. */
  originalFigure?: FigureSpec | null;
  originalFigurePresentation?: unknown;
  originalFigureText?: string;
  difficulty: VariantDifficulty;
  responseKind?: VariantResponseKind | 'auto';
  /**
   * 「배점 넣기」. Off unless the teacher turns it on: items made from then on (by AI or by hand) start with 배점.
   * Items already made are not touched; each item's own `points` is changed in the item editor.
   */
  includePoints?: boolean;
  /**
   * 「요청 사항」: what the teacher wants of the items 「AI 동형문항 만들기」 and 「배치 미리 만들기 (4종)」 make, in their
   * own words (wording, situation, conditions, choices, figure, illustration). Kept per case as typed and sent with
   * every generation as `teacherRequest`; the Worker cleans it and cuts it at 500. Empty or missing: nothing asked.
   */
  teacherRequest?: string;
  batchCount: number;
  items: ReconstructedItem[];
  selectedItemId: string | null;
  focusedTypeId?: string | null;
}

export interface FollowUpRecord {
  id: string;
  caseId: string;
  sourceQuestionId?: string;
  itemId?: string;
  checkpoint: 'immediate' | 'delayed_7d' | 'custom';
  dueAt: string;
  completedAt: string | null;
  promptText: string;
  studentResponse: string;
  supportLevel: SupportLevel;
  observationStatus: 'pending' | ObservationStatus;
  teacherNote: string;
  createdAt: string;
}

export type ReviewReasonCode =
  | 'source_unconfirmed'
  | 'support_unconfirmed'
  | 'evidence_stale'
  | 'observation_pending'
  | 'independent_check_needed'
  | 'followup_due'
  | 'followup_not_demonstrated';

export interface ReviewReason {
  code: ReviewReasonCode;
  label: string;
  targetStage: HStepsStage | 'followup';
  priority: number;
}

export interface StudentCase {
  id: string;
  title: string;
  studentLabel: string; // 번호 또는 별칭 (실명 금지)
  schoolLevel: SchoolLevel;
  unitId: string | null;
  standardIds: string[];
  typeRefs: string[];
  currentStage: HStepsStage;
  evidenceVersion: number;
  sourceConfirmed: boolean;
  staleStages: HStepsStage[];
  scan: ScanState;
  express: ExpressState;
  feedback: FeedbackState;
  reflect: ReflectState;
  followups: FollowUpRecord[];
  archived?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ReceiptSnapshot {
  serialNo: string;
  stage: HStepsStage;
  issuedAt: string;
  studentLabel: string;
  unitLabel: string;
  title: string;
  badgeText: string;
  badgeColor: string;
  problemText?: string;
  /** The core problem's figure (checked again by the server). */
  problemFigure?: FigureSpec | null;
  problemFigurePresentation?: unknown;
  problemFigureText?: string;
  problemIllustration?: PublicItemIllustration | null;
  prereqs?: Array<{ grade: string; concept: string; detail: string }>;
  resultBadge?: { label: string; color: string; bg: string };
  lookHere?: { heading: string; text: string; color: string; bg: string };
  reviewUnitLabel?: string;
  questions?: Array<{ id: string; text: string; sub?: string }>;
  strategies?: StrategyItem[];
  teacherMessage?: string;
  reconstructedItem?: {
    title: string;
    difficultyLabel: string;
    originalProblem?: string;
    prompt: string;
    choices?: ReconstructedChoice[];
    hint?: string;
    figure?: FigureSpec | null;
    figurePresentation?: unknown;
    figureText?: string;
    illustration?: PublicItemIllustration | null;
    box?: ExamBox;
    points?: ExamPoints;
  };
  totalCount: number;
  totalLabel: string;
}

export interface StoredReceipt {
  id: string;
  caseId: string | null;
  shareToken: string;
  shareUrl: string;
  serialNo: string;
  stage: HStepsStage;
  snapshot: ReceiptSnapshot;
  studentChecks: Record<string, boolean>;
  shareEnabled: boolean;
  expiresAt: string;
  createdAt: string;
  /** Set right after issuing with 「ATIMATH 탐구로 풀기」 on: whether the ATIMATH slide could be made. */
  ati?: { status: 'ready' | 'failed'; reason?: string; message?: string };
}

/** A signed-in account's own access state (GET /api/access/status). */
export type AccountAccessState = 'approved' | 'pending' | 'rejected' | 'unconfirmed';

/** One sign-up as the master sees it in the member approval list (GET /api/admin/members). */
export interface MemberSummary {
  id: string;
  email: string;
  name: string | null;
  providers: string[];
  createdAt: string | null;
  lastSignInAt: string | null;
  state: 'approved' | 'pending' | 'rejected';
  role: 'master' | 'teacher' | null;
  source: 'master-role' | 'master-email' | 'approved' | 'allowlist' | null;
  decidedAt: string | null;
  /** Providers the member saved a personal API key for (never the key or its mask). */
  personalKeys?: Array<'anthropic' | 'gemini'>;
  /** Member uses "개인 키로 연결" (personal key first). */
  personalKeyFirst?: boolean;
}

export interface AiProviderStatus {
  mode: 'live' | 'local-offline';
  authState?: 'authorized' | 'unauthorized' | 'signed_out' | 'network_error';
  /** Set when authState is 'unauthorized': why the signed-in account cannot use the app yet. */
  accessState?: AccountAccessState;
  userRole?: 'master' | 'teacher';
  userEmail?: string;
  preferences?: TeacherPreferences;
  tier1Claude: {
    configured: boolean;
    available: boolean;
    model: string;
    dailyLimit?: number;
  };
  tier2Vertex: {
    configured: boolean;
    available: boolean;
    model: string;
    thinkingLevel: string;
    fallbackModel: string;
    dailyLimit?: number;
  };
  tier3PersonalKey: {
    anthropicSaved: boolean;
    anthropicMask: string | null;
    geminiSaved: boolean;
    geminiMask: string | null;
    /** Model saved with each personal key (null = provider default). */
    anthropicModel?: string | null;
    geminiModel?: string | null;
    /** True when "개인 키로 연결" is on and a usable personal key exists. */
    preferredFirst?: boolean;
  };
  teacherDailyUsed: number;
  teacherDailyLimit: number;
  activeTier: 1 | 2 | 3 | 0;
  photoRetentionDays: number;
}

export interface AiResponseMeta {
  tier: 1 | 2 | 3;
  provider: 'anthropic' | 'vertex' | 'byok_anthropic' | 'byok_gemini';
  model: string;
  fallbackFrom?: string[];
  /** Personal-key-first account whose own key failed; this answer came from the shared pool. */
  personalKeyFailed?: boolean;
}
