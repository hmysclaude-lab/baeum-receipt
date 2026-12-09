import type {
  CurriculumCoreData,
  DiagnosticQuestion,
  ExpressResult,
  FeedbackResult,
  ReconstructedItem,
  ScanResult,
  StudentCase,
} from '../types/domain.ts';
import { getPrereqLevels, unitRank } from './curriculum.ts';
import { STRATEGIES_CATALOG } from '../../worker/ai/prompts.ts';

export const ERROR_TYPES: Record<string, string> = {
  '개념 이해': '처음 틀린 줄에서 쓴 방법이 맞는지 쉬운 수로 확인하고, 그 줄부터 다시 풀어 볼까요?',
  '절차': '방법이 바뀐 줄을 찾아, 그 줄부터 순서대로 다시 풀어 볼까요?',
  '계산 실수': '계산이 틀린 줄을 찾아 그 계산만 다시 해 볼까요? 어림한 값과도 비교해 볼까요?',
  '문제 이해': '구하라는 것을 내 말로 다시 말하고, 그에 맞게 식을 다시 세워 볼까요?',
  '기록 누락': '빠진 계산을 한 줄씩 적으면서 그 부분을 다시 풀어 볼까요?',
  '풀이 없음': '구하라는 것에 밑줄을 긋고, 첫 번째 식만 먼저 써 볼까요?',
};

export const STRATEGY_BY_ERROR: Record<string, string[]> = {
  '개념 이해': ['그림 그리기', '쉬운 수로 바꾸기'],
  '절차': ['한 줄씩 쓰기', '검산하기'],
  '계산 실수': ['어림하기', '검산하기'],
  '문제 이해': ['구하는 것 밑줄', '그림 그리기'],
  '기록 누락': ['한 줄씩 쓰기', '자리 맞춰 쓰기'],
  '풀이 없음': ['구하는 것 밑줄', '쉬운 수로 바꾸기'],
};

export const RESULT_STYLES: Record<'정답' | '부분 정답' | '오답', { color: string; bg: string; label: string }> = {
  정답: { color: '#15803d', bg: '#dcfce7', label: '✔ 잘 풀었어요' },
  '부분 정답': { color: '#b45309', bg: '#fef3c7', label: '△ 거의 다 왔어요' },
  오답: { color: '#b91c1c', bg: '#fee2e2', label: '✕ 다시 살펴봐요' },
};

export { STRATEGIES_CATALOG };

export function haeyo(text: string): string {
  return String(text || '')
    .replace(/볼래\?/g, '볼까요?')
    .replace(/줄래\?/g, '줄래요?')
    .replace(/할래\?/g, '할까요?')
    .replace(/했니\?/g, '했나요?')
    .replace(/니\?/g, '나요?')
    .replace(/까\?/g, '까요?')
    .replace(/지\?/g, '죠?');
}

export function createBlankCase(unitId: string | null = null): StudentCase {
  const now = new Date().toISOString();
  return {
    id: `case_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    title: '새 학습 진단 사례',
    studentLabel: '',
    schoolLevel: 'middle',
    unitId,
    standardIds: [],
    typeRefs: [],
    currentStage: 'scan',
    evidenceVersion: 1,
    sourceConfirmed: false,
    staleStages: [],
    scan: {
      problem: '',
      photoId: null,
      result: null,
      selectedIds: [],
      marks: {},
      customQuestions: [],
      basicMode: false,
    },
    express: {
      problem: '',
      memo: '',
      photoId: null,
      result: null,
      selectedIds: [],
      customQuestions: [],
      manualMode: false,
      includeBasicItem: false,
    },
    feedback: {
      result: null,
      teacherMessage: '',
    },
    reflect: {
      originalProblem: '',
      difficulty: 'same',
      batchCount: 1,
      items: [],
      selectedItemId: null,
      focusedTypeId: null,
    },
    followups: [],
    archived: false,
    createdAt: now,
    updatedAt: now,
  };
}

export function buildOfflineScan(core: CurriculumCoreData, unitId: string): ScanResult {
  const unitMap = new Map(core.units.map((u) => [u.id, u]));
  const u = unitMap.get(unitId);
  if (!u) {
    return { problemSummary: '단원을 먼저 선택해 주세요.', steps: [], prereq: [], questions: [] };
  }
  const preIds = getPrereqLevels(unitMap, u.id, 3)
    .flat()
    .sort((a, b) => unitRank(unitMap.get(b)) - unitRank(unitMap.get(a)))
    .slice(0, 3);

  const prereq = preIds.map((pid) => {
    const pu = unitMap.get(pid)!;
    const b = core.bank[pid];
    return {
      unitId: pid,
      concept: pu.name,
      why: b ? b.points.slice(0, 2).join(', ') : `${pu.gradeLabel} 선수 단원`,
      grade: 'direct' as const,
    };
  });

  const questions: DiagnosticQuestion[] = preIds.map((pid, idx) => {
    const pu = unitMap.get(pid)!;
    const b = core.bank[pid];
    const check = b?.levels.find((l) => l.level === '확인');
    const basic = b?.levels.find((l) => l.level === '기초');
    return {
      id: `q_off_scan_${idx + 1}`,
      unitId: pid,
      standardIds: pu.standardIds.slice(0, 2),
      kind: '확인 질문',
      text: check?.text || haeyo(pu.rootQuestion),
      purpose: `${pu.gradeLabel} ${pu.name} 선수 이해 확인`,
      lookFor: b ? b.points.slice(0, 2) : ['개념의 의미를 자신의 말로 설명하는지 확인'],
      answer: check?.answer || '',
      ifStuck: basic ? `기초로: ${basic.text}` : '',
      supportLevel: 'unselected',
    };
  });

  const curBank = core.bank[u.id]?.levels.find((l) => l.level === '확인');
  if (curBank) {
    questions.push({
      id: 'q_off_scan_basic',
      unitId: u.id,
      standardIds: u.standardIds.slice(0, 2),
      kind: '기초 문제',
      text: curBank.text,
      purpose: '현재 단원 출발점 기초 확인',
      lookFor: ['기본 절차 수행 여부 확인'],
      answer: curBank.answer,
      ifStuck: core.bank[u.id]?.levels.find((l) => l.level === '기초')?.text || '',
      supportLevel: 'unselected',
    });
  }

  return {
    problemSummary: `${u.gradeLabel} ${u.name} 단원의 교육과정 선수 계열로 만든 기본 진단 질문이에요.`,
    steps: [],
    prereq,
    questions,
    scopeNote: 'AI 호출 없이 교육과정 선수 계열과 진단 사다리(BANK)로 구성했습니다.',
  };
}

export function buildOfflineExpress(
  core: CurriculumCoreData,
  unitId: string,
  errorType = '개념 이해',
  rootUnitId: string | null = null,
): ExpressResult {
  const unitMap = new Map(core.units.map((u) => [u.id, u]));
  const u = unitMap.get(unitId);
  const questions: DiagnosticQuestion[] = [
    {
      id: 'q_off_ex_focus',
      unitId,
      kind: '초점 질문',
      text: ERROR_TYPES[errorType] || ERROR_TYPES['개념 이해'],
      purpose: '처음 어긋난 풀이 줄을 스스로 재점검하도록 유도',
      lookFor: ['틀린 지점을 스스로 찾아 말로 설명하는지 관찰'],
      answer: '',
      supportLevel: 'unselected',
    },
  ];
  const candidateIds = [
    ...(rootUnitId ? [rootUnitId] : []),
    ...(u?.prereqUnitIds || []),
  ].filter((id, i, arr) => id && unitMap.has(id) && arr.indexOf(id) === i);

  candidateIds.slice(0, 3).forEach((pid, idx) => {
    const pu = unitMap.get(pid)!;
    const check = core.bank[pid]?.levels.find((l) => l.level === '확인');
    questions.push({
      id: `q_off_ex_pre_${idx + 1}`,
      unitId: pid,
      kind: '선수 개념 질문',
      text: check?.text || haeyo(pu.rootQuestion),
      purpose: `${pu.gradeLabel} ${pu.name} 선수 개념 확인`,
      lookFor: ['선행 원리를 현재 문제와 연결하는지 관찰'],
      answer: check?.answer || '',
      supportLevel: 'unselected',
    });
  });

  return {
    problemUnitId: unitId,
    transcript: '',
    transcriptConfirmed: false,
    workType: '풀이 있음',
    result: '오답',
    errorType,
    studentAnswer: '',
    correctAnswer: '',
    diagnosis: '',
    rootUnitId: rootUnitId || candidateIds[0] || null,
    rootConcept: rootUnitId ? unitMap.get(rootUnitId)?.name || '' : '',
    remedy: '',
    focus: '',
    analysis: '',
    strength: '',
    understandingEvidence: [],
    errorObservations: [],
    questions,
    basicItem: null,
  };
}

export function buildOfflineFeedback(core: CurriculumCoreData, unitId: string | null, errorType?: string): FeedbackResult {
  const u = unitId ? core.units.find((x) => x.id === unitId) : undefined;
  const names = [...(STRATEGY_BY_ERROR[errorType || ''] || ['그림 그리기', '검산하기'])];
  const label = u ? `${u.name} ${u.aliases.join(' ')}` : '';
  if (/소수/.test(label)) names.unshift('소수점 위치 확인');
  else if (/함수|좌표/.test(label)) names.unshift('표 만들기');
  else if (/도형|삼각형|사각형|원/.test(label)) names.unshift('그림 그리기');
  const unique = Array.from(new Set(names)).slice(0, 2);
  return {
    strategies: unique.map((name) => ({ name, how: STRATEGIES_CATALOG[name] || '' })),
  };
}

export const SAMPLE_CASE_DATA: {
  unitId: string;
  problem: string;
  memo: string;
  scan: ScanResult;
  express: ExpressResult;
  feedback: FeedbackResult;
  reconstructed: ReconstructedItem[];
} = {
  unitId: 'm1_int',
  problem: '$(-\\frac{2}{3}) \\div \\frac{4}{9}$ 를 계산하시오.',
  memo: "역수를 어디에 취하냐고 물었더니 '앞에 있는 걸 뒤집는다'고 함",
  scan: {
    __sample: true,
    problemSummary: '부호가 있는 유리수의 나눗셈 — 몫의 부호 정하기 + 나누는 수의 역수 곱하기 + 약분',
    steps: [
      '몫의 부호 정하기 (음수 ÷ 양수 = 음수)',
      '나누는 수 $\\frac{4}{9}$를 역수 $\\frac{9}{4}$로 바꾸어 곱하기',
      '$\\frac{2}{3} \\times \\frac{9}{4} = \\frac{18}{12}$ 계산 후 기약분수로 약분하기',
      '부호를 붙여 $-\\frac{3}{2}$ 얻기',
    ],
    prereq: [
      { unitId: 'u62_fracdiv', concept: '분수÷분수와 역수', why: '$\\div \\frac{4}{9}$를 $\\times \\frac{9}{4}$로 바꾸는 단계', grade: 'direct' },
      { unitId: 'u52_fracmul', concept: '분수의 곱셈', why: '$\\frac{2}{3} \\times \\frac{9}{4}$ 계산', grade: 'direct' },
      { unitId: 'u51_reduce', concept: '약분과 기약분수', why: '$\\frac{18}{12}$를 $\\frac{3}{2}$로 간단히 하기', grade: 'background' },
    ],
    questions: [
      {
        id: 'smp_scan_1',
        unitId: 'u61_fracdiv',
        kind: '확인 질문',
        text: '$2 \\div \\frac{1}{3}$은 왜 $6$일까요? $\\frac{1}{3}$이 $2$ 안에 몇 번 들어가는지로 설명해 볼까요?',
        purpose: '분수 나눗셈의 포함제 의미와 역수 변환의 이유 확인',
        lookFor: ['1 안에 1/3이 3번 들어감을 먼저 말하는지 확인', '단순히 뒤집어 곱한다고만 답하는지 구분'],
        answer: '$1$ 안에 $\\frac{1}{3}$이 $3$번이므로 $2$ 안에는 $6$번',
        ifStuck: '$1 \\div \\frac{1}{2}$을 막대 그림으로 먼저 그려 보게 하기',
        supportLevel: 'unselected',
      },
      {
        id: 'smp_scan_2',
        unitId: 'u62_fracdiv',
        kind: '확인 질문',
        text: '분수의 나눗셈을 곱셈으로 바꿀 때, 앞의 수와 뒤의 수 중 어느 수를 뒤집어야 할까요?',
        purpose: '나누는 수(제수)를 역수로 취하는 기준 인식 여부 확인',
        lookFor: ['나누는 수(뒤의 수)를 정확히 지목하는지 관찰'],
        answer: '나누는 수(뒤의 수)',
        ifStuck: '$6 \\div 2$를 $6 \\times \\frac{1}{2}$로 바꾸는 자연수 예시와 비교하기',
        supportLevel: 'unselected',
      },
      {
        id: 'smp_scan_3',
        unitId: 'u51_reduce',
        kind: '확인 질문',
        text: '$\\frac{18}{12}$를 가장 간단한 분수로 나타내려면 어떤 수로 나누어야 할까요?',
        purpose: '최대공약수를 이용한 기약분수 약분 확인',
        lookFor: ['공약수 2, 3, 6 중 최대공약수 6을 찾는지 확인'],
        answer: '최대공약수 $6$으로 나누어 $\\frac{3}{2}$',
        ifStuck: '12와 18의 공약수를 먼저 모두 찾아보게 하기',
        supportLevel: 'unselected',
      },
      {
        id: 'smp_scan_4',
        unitId: 'm1_int',
        kind: '기초 문제',
        text: '$\\frac{3}{4} \\div \\frac{3}{8}$을 계산해 볼까요?',
        purpose: '부호 없는 분수÷분수 30초 기초 계산 확인',
        lookFor: ['역수 변환 후 약분까지 정확히 수행하는지 관찰'],
        answer: '$2$',
        ifStuck: '$\\frac{3}{8}$이 $\\frac{3}{4}$ 안에 몇 번 들어가는지 그림으로 확인',
        supportLevel: 'unselected',
      },
    ],
    scopeNote: '체험용 예시입니다. 실제 수업에서는 학생 반응(○△✕)과 도움 조건을 함께 기록합니다.',
  },
  express: {
    __sample: true,
    problemUnitId: 'm1_int',
    transcript: '(-2/3) ÷ (4/9)\n= (-3/2) × (4/9)\n= -12/18\n= -2/3',
    transcriptConfirmed: false,
    workType: '풀이 있음',
    result: '오답',
    errorType: '개념 이해',
    studentAnswer: '$-\\frac{2}{3}$',
    correctAnswer: '$-\\frac{3}{2}$',
    diagnosis: '2번째 줄에서 나누는 수($\\frac{4}{9}$)가 아닌 나누어지는 수($-\\frac{2}{3}$)를 역수로 바꿈',
    rootUnitId: 'u62_fracdiv',
    rootConcept: '(분수)÷(분수)의 의미와 나누는 수의 역수',
    remedy: '나누는 수의 역수를 곱하는 이유를 자연수 예시와 막대 그림으로 다시 짚기',
    focus: '',
    analysis: '부호 결정과 약분은 아주 정확해요! 나눗셈을 곱셈으로 바꾸는 2번째 줄에서 어느 수를 뒤집었는지 다시 살펴봐요.',
    strength: '음수÷양수의 부호 결정과 최대공약수(6)를 이용한 약분 절차를 정확하게 수행함',
    understandingEvidence: [
      {
        segmentId: 'line-3',
        quote: '= -12/18',
        status: 'demonstrated',
        interpretation: '음수×양수의 부호 규칙과 분자·분모 곱셈 절차는 정확히 수행한 것으로 관찰됨',
      },
      {
        segmentId: 'line-4',
        quote: '= -2/3',
        status: 'demonstrated',
        interpretation: '분자와 분모를 최대공약수 6으로 나누어 기약분수로 약분하는 기능 확인됨',
      },
    ],
    errorObservations: [
      {
        segmentId: 'line-2',
        quote: '= (-3/2) × (4/9)',
        label: '역수 대상 혼동 (관찰 제안)',
        reason: '나누는 수 4/9 대신 나누어지는 수 -2/3을 뒤집어 곱함. 면담 메모의 "앞에 있는 걸 뒤집는다" 발화와 일치하는 가설임.',
        teacherDecision: 'pending',
      },
    ],
    questions: [
      {
        id: 'smp_ex_1',
        unitId: 'm1_int',
        kind: '초점 질문',
        text: '2번째 줄에서 $\\div \\frac{4}{9}$를 곱셈으로 바꿀 때 어느 수를 뒤집어야 할까요? 그 줄부터 다시 풀어 볼까요?',
        purpose: '역수 대상 혼동을 스스로 수정하고 2번째 줄부터 재수행 확인',
        lookFor: ['(-2/3) × (9/4)로 고쳐 쓰는지 확인'],
        answer: '$\\frac{4}{9}$를 뒤집어 $\\times \\frac{9}{4}$, 답 $-\\frac{3}{2}$',
        ifStuck: '$6 \\div 2$를 곱셈으로 바꿀 때 $6$과 $2$ 중 어느 수를 뒤집는지 비교',
        supportLevel: 'unselected',
      },
      {
        id: 'smp_ex_2',
        unitId: 'u62_fracdiv',
        kind: '선수 개념 질문',
        text: '$6 \\div 2$를 곱셈식으로 바꾸면 $6 \\times \\frac{1}{2}$과 $\\frac{1}{6} \\times 2$ 중 어느 것과 같을까요?',
        purpose: '익숙한 자연수 나눗셈으로 제수 역수의 불변성 직관 확인',
        lookFor: ['결과가 3이 되는 식이 6 × 1/2임을 스스로 발견하는지 관찰'],
        answer: '$6 \\times \\frac{1}{2} = 3$',
        ifStuck: '사탕 6개를 2명에게 나누는 상황으로 6 × 1/2 확인',
        supportLevel: 'unselected',
      },
      {
        id: 'smp_ex_3',
        unitId: 'u61_fracdiv',
        kind: '선수 개념 질문',
        text: '$1 \\div \\frac{1}{4}$은 얼마일까요? $1$ 안에 $\\frac{1}{4}$이 몇 번 들어가는지로 설명해 볼까요?',
        purpose: '단위분수 나눗셈의 의미 확인',
        lookFor: ['포함제 의미로 4가 됨을 설명하는지 확인'],
        answer: '$4$',
        supportLevel: 'unselected',
      },
    ],
    basicItem: { text: '$\\frac{3}{5} \\div \\frac{2}{7}$을 계산해 볼까요?', answer: '$\\frac{21}{10}$' },
  },
  feedback: {
    __sample: true,
    usedScanSignals: true,
    strategies: [
      { name: '쉬운 수로 바꾸기', how: '$6 \\div 2 = 6 \\times \\frac{1}{2}$처럼 뒤의 수를 뒤집는 규칙을 떠올린 뒤 2번째 줄에 적용해 봐요.' },
      { name: '검산하기', how: '구한 답에 $\\frac{4}{9}$를 다시 곱했을 때 처음 수 $-\\frac{2}{3}$가 나오는지 확인해 봐요.' },
    ],
  },
  reconstructed: [
    {
      id: 'smp_rec_1',
      __sample: true,
      title: '유리수의 나눗셈 (동형)',
      conceptTag: '유리수의 나눗셈 · 역수',
      difficulty: 'same',
      responseKind: 'math-input',
      originalProblem: '$(-\\frac{2}{3}) \\div \\frac{4}{9}$ 를 계산하시오.',
      prompt: '$(-\\frac{4}{5}) \\div \\frac{8}{15}$ 를 계산하시오.',
      choices: [],
      answer: { canonical: '$-\\frac{3}{2}$', acceptable: ['-3/2', '-1.5'] },
      hint: '나눗셈을 곱셈으로 바꿀 때 나누는 수 $\\frac{8}{15}$의 역수를 곱해 봐요.',
      explanation: '음수÷양수의 부호는 음수이고, 나누는 수 $\\frac{8}{15}$를 역수 $\\frac{15}{8}$로 바꾸어 곱한 뒤 약분합니다.',
      analysis: {
        strategy: '부호를 먼저 정한 뒤 나누는 수의 역수를 곱하고 교차 약분합니다.',
        commonMistake: '나누어지는 수(앞의 분수)를 뒤집어 곱하는 실수가 자주 발생합니다.',
      },
      solutionSteps: [
        '몫의 부호를 음수($-$)로 결정합니다.',
        '나누는 수 $\\frac{8}{15}$의 역수 $\\frac{15}{8}$을 곱합니다: $(-\\frac{4}{5}) \\times \\frac{15}{8}$.',
        '$4$와 $8$을 $4$로, $5$와 $15$를 $5$로 약분하면 $-\\frac{3}{2}$입니다.',
      ],
      keptCondition: '음수÷양수, 교차 약분 가능, 가분수 정답 유지',
      checkExpr: '(-4/5)/(8/15)',
      figure: null,
      providerTier: 0,
      modelUsed: 'sample',
    },
    {
      id: 'smp_rec_2',
      __sample: true,
      title: '일차함수 그래프와 직각삼각형 넓이 (도형 SVG 예시)',
      conceptTag: '좌표평면 · 일차함수 절편',
      difficulty: 'similar',
      responseKind: 'math-input',
      originalProblem: '일차함수 $y = -2x + 4$의 그래프와 $x$축, $y$축으로 둘러싸인 삼각형의 넓이를 구하시오.',
      prompt: '그림과 같이 일차함수 $y = -\\frac{3}{2}x + 6$의 그래프가 $x$축, $y$축과 만나는 점을 각각 $A, B$라 할 때, 삼각형 $OAB$의 넓이를 구하시오.',
      choices: [],
      answer: { canonical: '$12$', acceptable: ['12'] },
      hint: '$x$절편(점 $A$)과 $y$절편(점 $B$)의 좌표를 먼저 구해 밑변과 높이를 찾아 봐요.',
      explanation: '$x$절편은 $4$, $y$절편은 $6$이므로 삼각형 $OAB$의 넓이는 $\\frac{1}{2} \\times 4 \\times 6 = 12$입니다.',
      analysis: {
        strategy: '식에서 $y=0$을 대입해 $x$절편을, $x=0$을 대입해 $y$절편을 구합니다.',
        commonMistake: '절편의 부호나 $\\frac{1}{2}$ 곱셈을 빠뜨려 밑변×높이로 답하는 실수가 흔합니다.',
      },
      solutionSteps: [
        '$x=0$을 대입하면 $y=6$이므로 $B(0, 6)$입니다.',
        '$y=0$을 대입하면 $-\\frac{3}{2}x + 6 = 0 \\Rightarrow x = 4$이므로 $A(4, 0)$입니다.',
        '$\\triangle OAB = \\frac{1}{2} \\times 4 \\times 6 = 12$입니다.',
      ],
      keptCondition: '좌표축 교점 직각삼각형 넓이 (SVG 자동 검증 예시)',
      checkExpr: '0.5 * 4 * 6',
      figure: {
        schemaVersion: 'ati-figure/1',
        kind: 'graph',
        caption: '일차함수 그래프와 두 축의 교점 A, B가 이루는 삼각형 OAB',
        axes: {
          xMin: -2,
          xMax: 6,
          yMin: -2,
          yMax: 8,
          xStep: 2,
          yStep: 2,
          xName: 'x',
          yName: 'y',
          equal: true,
          grid: true,
        },
        points: [
          { name: 'O', rule: 'xy', refs: [], values: [0, 0], mark: 'none', label: 'O' },
          { name: 'A', rule: 'xy', refs: [], values: [4, 0], mark: 'dot', label: 'A' },
          { name: 'B', rule: 'xy', refs: [], values: [0, 6], mark: 'dot', label: 'B' },
        ],
        functions: [
          { name: 'f', expr: '-1.5*x + 6', min: -1.5, max: 5.5, style: 'solid', label: 'y = -3/2 x + 6' },
        ],
        items: [
          { type: 'polygon', refs: ['O', 'A', 'B'], values: [], text: '', style: 'fill' },
          { type: 'curve', refs: ['f'], values: [], text: '', style: 'solid' },
          { type: 'right-angle', refs: ['A', 'O', 'B'], values: [], text: '', style: 'solid' },
        ],
        checks: [
          { type: 'ongraph', refs: ['f', 'A', 'B'], values: [] },
        ],
      },
      providerTier: 0,
      modelUsed: 'sample',
    },
  ],
};
