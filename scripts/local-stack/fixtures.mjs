/**
 * Ready-made data for the local stack: practice accounts, a 수능-style variant item with a figure, and the rows a
 * teacher's saved case and an issued receipt are made of. Plain data only (no imports from the app), so a
 * half-edited source file elsewhere in the repository cannot break seeding.
 */

/** Practice accounts. `teacher` is approved (a master set role=teacher); `master` is listed in MASTER_EMAILS. */
export const USERS = Object.freeze({
  teacher: { email: 'teacher@local.test', name: '김교사', role: 'teacher', label: '승인된 선생님' },
  master: { email: 'master@local.test', name: '운영자', role: null, label: '마스터 (MASTER_EMAILS)' },
  pending: { email: 'pending@local.test', name: '새 선생님', role: null, label: '승인 대기 중' },
});

/**
 * The geometry exemplar of worker/ai/prompts.ts (PROMPT_GEOMETRY_EXEMPLAR), copied: a right triangle with legs
 * 3 and 4 and hypotenuse x. It passes the figure gate; the scenario checks that by issuing a receipt, where the
 * Worker gates the figure again and would drop it.
 */
export const RIGHT_TRIANGLE_FIGURE = Object.freeze({
  schemaVersion: 'ati-figure/1',
  kind: 'geometry',
  caption: '각 C가 직각인 직각삼각형 ABC. 변 AC는 3, 변 BC는 4, 변 AB는 x',
  axes: { xMin: 0, xMax: 0, yMin: 0, yMax: 0, xStep: 0, yStep: 0, xName: '', yName: '', equal: false, grid: false },
  points: [
    { name: 'C', rule: 'xy', refs: [], values: [0, 0], mark: 'none', label: 'C' },
    { name: 'B', rule: 'xy', refs: [], values: [4, 0], mark: 'none', label: 'B' },
    { name: 'A', rule: 'xy', refs: [], values: [0, 3], mark: 'none', label: 'A' },
  ],
  functions: [],
  items: [
    { type: 'polygon', refs: ['A', 'B', 'C'], values: [], text: '', style: 'solid' },
    { type: 'right-angle', refs: ['A', 'C', 'B'], values: [], text: '', style: 'solid' },
    { type: 'length', refs: ['A', 'C'], values: [], text: '3', style: 'solid' },
    { type: 'length', refs: ['C', 'B'], values: [], text: '4', style: 'solid' },
    { type: 'length', refs: ['A', 'B'], values: [], text: 'x', style: 'solid' },
  ],
  checks: [
    { type: 'len', refs: ['A', 'C'], values: [3] },
    { type: 'len', refs: ['C', 'B'], values: [4] },
    { type: 'angle', refs: ['A', 'C', 'B'], values: [90] },
  ],
});

/**
 * A finished variant item as the R stage keeps it (`ReconstructedItem`): stem, a (가)(나) box, a figure and
 * ①~⑤ with ③ as the answer. Nothing in it trips the issue-time warnings (no check warning, no answer in the
 * hint), so 「이 문항으로 영수증 발급」 opens the receipt without a confirmation dialog.
 */
export function variantItem(overrides = {}) {
  return {
    id: crypto.randomUUID(),
    title: '직각삼각형의 빗변의 길이',
    conceptTag: '피타고라스 정리',
    difficulty: 'same',
    responseKind: 'multiple-choice',
    originalProblem: '$\\angle C=90^\\circ$인 직각삼각형 $ABC$에서 $\\overline{AC}=6$, $\\overline{BC}=8$일 때, $\\overline{AB}$의 길이를 구하시오.',
    prompt: '그림과 같이 $\\angle C=90^\\circ$인 직각삼각형 $ABC$가 다음 조건을 만족시킬 때, $x$의 값은?',
    box: { kind: 'conditions', items: ['$\\overline{AC}=3$', '$\\overline{BC}=4$'] },
    choices: [
      { id: '1', text: '$3$' },
      { id: '2', text: '$4$' },
      { id: '3', text: '$5$' },
      { id: '4', text: '$6$' },
      { id: '5', text: '$7$' },
    ],
    answer: { choiceId: '3', canonical: '5', acceptable: [] },
    hint: '직각을 낀 두 변과 빗변 사이의 관계를 떠올려 보세요.',
    explanation: '피타고라스 정리에 의해 $x^2=3^2+4^2=25$이고 $x>0$이므로 $x=5$이다.',
    analysis: {
      strategy: '직각을 낀 두 변의 길이의 제곱의 합이 빗변의 길이의 제곱과 같음을 이용한다.',
      commonMistake: '두 변의 길이를 그대로 더해 $7$이라고 답하는 경우가 많다.',
    },
    solutionSteps: ['$x^2=3^2+4^2$', '$x^2=25$', '$x>0$이므로 $x=5$'],
    keptCondition: '직각삼각형에서 두 변의 길이가 주어지고 나머지 한 변의 길이를 구한다.',
    checkExpr: '',
    checkWarning: '',
    figureText: '',
    figure: structuredClone(RIGHT_TRIANGLE_FIGURE),
    figureGuardWarning: null,
    providerTier: 1,
    modelUsed: 'local-fixture',
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

/**
 * A saved case as a `cases` row (the shape src/lib/api.ts `saveCaseRecord` writes): opened at R with the given
 * variant items. `unitId` m2_pyth is 중2 피타고라스 정리 in public/data/curriculum-core.json.
 */
export function caseRow({
  id = crypto.randomUUID(),
  teacherId,
  title = '피타고라스 정리 다시 풀기',
  studentLabel = '7번',
  unitId = 'm2_pyth',
  stage = 'reflect',
  items = [variantItem()],
  coreProblem = '$\\angle C=90^\\circ$인 직각삼각형 $ABC$에서 $\\overline{AC}=6$, $\\overline{BC}=8$일 때, $\\overline{AB}$의 길이를 구하시오.',
} = {}) {
  if (!teacherId) throw new Error('caseRow: teacherId is required');
  return {
    id,
    teacher_id: teacherId,
    title,
    student_label: studentLabel,
    school_level: 'middle',
    unit_id: unitId,
    standard_ids: unitId === 'm2_pyth' ? ['9수03-15'] : [],
    type_refs: [],
    current_stage: stage,
    evidence_version: 1,
    source_confirmed: false,
    has_unconfirmed_support: false,
    stale_stages: [],
    archived: false,
    scan_state: {
      problem: coreProblem,
      photoId: null,
      result: null,
      selectedIds: [],
      marks: {},
      customQuestions: [],
      basicMode: false,
      problemOrigin: 'teacher',
      problemConfirmed: true,
    },
    express_state: {
      problem: '',
      memo: '',
      photoId: null,
      result: null,
      selectedIds: [],
      customQuestions: [],
      manualMode: false,
      includeBasicItem: false,
    },
    feedback_state: { result: null, teacherMessage: '' },
    reflect_state: {
      originalProblem: coreProblem,
      difficulty: 'same',
      responseKind: 'multiple-choice',
      batchCount: 1,
      items,
      selectedItemId: items[0]?.id ?? null,
      focusedTypeId: null,
    },
  };
}

/** What the teacher's browser sends when it issues a receipt for a variant item (src/App.tsx, handleIssueVariantReceipt). */
export function variantSnapshot(item, { studentLabel = '7번', unitLabel = '중2 피타고라스 정리' } = {}) {
  return {
    serialNo: 'R-000000-001',
    stage: 'reflect',
    issuedAt: new Date().toLocaleString('ko-KR'),
    studentLabel,
    unitLabel,
    title: '질문 영수증',
    badgeText: 'S · 메타인지 성찰',
    badgeColor: '#1d56b8',
    reconstructedItem: {
      title: item.title,
      difficultyLabel: '동형 문제',
      originalProblem: item.originalProblem,
      prompt: item.prompt,
      choices: item.responseKind === 'multiple-choice' ? item.choices.map(({ id, text }) => ({ id, text })) : undefined,
      hint: item.hint,
      figure: item.figure,
      figureText: item.figureText,
      ...(item.box?.items?.length ? { box: item.box } : {}),
      ...(item.points ? { points: item.points } : {}),
    },
    teacherMessage: '혼자 끝까지 풀 수 있다면, 이 개념을 정말 이해한 거예요.',
    totalCount: 1,
    totalLabel: '문항',
  };
}

/** The server-only answer key that goes with `variantSnapshot` (src/lib/live/answerKey.ts, buildReceiptAnswerKey). */
export function variantAnswerKey(item) {
  return {
    reconstructed: {
      responseKind: item.responseKind,
      ...(item.answer.choiceId ? { choiceId: item.answer.choiceId } : {}),
      canonical: String(item.answer.canonical || ''),
      ...(item.answer.acceptable?.length ? { acceptable: item.answer.acceptable.map(String) } : {}),
      ...(item.choices?.length ? { choices: item.choices.map((ch) => ({ id: ch.id, text: ch.text })) } : {}),
    },
  };
}

/**
 * A stroke as a room stores it (`LiveStroke`), for a pad seeded with old ink. Points are in paper units:
 * x 0..1000, y 0..600 per page (pages stack downward).
 */
export function inkStroke({ points, author = 'student', color, width = 4, tool = 'pen', at = Date.now() - 86_400_000, id } = {}) {
  if (!Array.isArray(points) || points.length < 2) throw new Error('inkStroke: at least two points');
  return {
    id: id ?? `old-${crypto.randomUUID().slice(0, 12)}`,
    tool,
    color: color ?? (author === 'teacher' ? '#e03131' : '#1e1e1e'), // the pads' default pens
    width,
    points: points.map(([x, y]) => ({ x, y })),
    author,
    t0: at,
    t1: at + 400,
  };
}
