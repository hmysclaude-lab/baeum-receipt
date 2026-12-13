import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { detectCapabilities, withRuntime } from './capabilities.mjs';
import { createWorkerClient, parseJob } from './client.mjs';
import { ConfigError, loadConfig, readWorkerSecret, resolveConfig, TOOL_DIR, validateConfig } from './config.mjs';
import { createLogger } from './log.mjs';
import { runJob } from './pipeline.mjs';
import { ILLUSTRATION_PLAN_SCHEMA, loadGuidelines } from './prompts.mjs';
import {
  buildIllustrationGenerationPrompt,
  buildIllustrationReviewPrompt,
  detachFigureReference,
  ILLUSTRATION_REVIEW_SYSTEM,
  ILLUSTRATION_TOPIC_CUES,
  sanitizeIllustrationPlan,
} from './style.mjs';
import { answersLocallyEqual, cleanFigureSpec, lintExamItem, normalizeExamItem } from './validate.mjs';
import { createImageState, parseArgs, runWorker } from './worker.mjs';

test('style.mjs mirrors pedagogical CSAT prompt structure, broad topic cues, and detaches leading figure reference cleanly', () => {
  const prompt = buildIllustrationGenerationPrompt('A student setting one drawn ball beside an opaque cloth bag.', {
    comprehensionGoal: '비복원 추출 동작과 미지 개수의 은닉을 이해시킨다.',
    mustShow: ['Drawn ball placed beside the bag', 'Opaque closed cloth bag'],
    mustHide: ['Unknown remaining ball count inside bag'],
    allowedText: '',
    issues: ['Remove stray letter A'],
  });
  assert.match(prompt, /math-problem-context-illustration/);
  assert.match(prompt, /g3A_11i\.png/);
  assert.match(prompt, /Comprehension goal/);
  assert.match(prompt, /Condition anchors that MUST be clearly visible/);
  assert.match(prompt, /SPOILER-FREE CONCEALMENT/);
  assert.match(prompt, /STRICTLY NO letters, NO Korean/);
  assert.match(prompt, /Remove stray letter A/);

  const review = buildIllustrationReviewPrompt({
    stem: '한쪽 벽면을 이용해 울타리를 친다.',
    scene: 'A student setting up a three-sided fence against a straight garden wall.',
    comprehensionGoal: '벽면 한쪽에는 울타리가 필요 없다는 공간 제약을 이해시킨다.',
    mustShow: ['Straight wall forming one side of the rectangular enclosure'],
    mustHide: ['Maximum area dimensions or optimal ratio'],
    answerCanonical: '50',
  });
  assert.match(ILLUSTRATION_REVIEW_SYSTEM, /단순 장식·맥락 이해 기여 부족/);
  assert.match(review, /\[이해 목표/);
  assert.match(review, /\[반드시 보여줄 조건 앵커 \(mustShow\)\]/);
  assert.match(review, /\[절대 드러내지 말아야 할 미지수·결과 스포일러 \(mustHide\)\]/);
  assert.ok(ILLUSTRATION_PLAN_SCHEMA.anyOf[0].required.includes('comprehensionGoal'));
  assert.ok(ILLUSTRATION_PLAN_SCHEMA.anyOf[0].required.includes('mustShow'));
  assert.ok(ILLUSTRATION_PLAN_SCHEMA.anyOf[0].required.includes('mustHide'));

  assert.equal(ILLUSTRATION_TOPIC_CUES.some(re => re.test('두 학생이 호수 둘레를 반대 방향으로 출발한다.')), true);
  assert.equal(ILLUSTRATION_TOPIC_CUES.some(re => re.test('문구점에서 연필 3자루와 지우개 2개를 샀다.')), false);

  const withDigits = buildIllustrationGenerationPrompt('Five cards on a desk.', { allowedText: 'card digits 1, 2, 3, 4, 5' });
  assert.match(withDigits, /ONLY draw the minimal numerals\/marks explicitly required by the scene \(card digits 1, 2, 3, 4, 5\)/);

  assert.equal(detachFigureReference('그림과 같이 주머니에 흰 공 3개와 검은 공 4개가 있다. 확률은?'), '주머니에 흰 공 3개와 검은 공 4개가 있다. 확률은?');
  assert.equal(detachFigureReference('그림과 같이 주머니에서 그림의 공을 꺼낼 때 확률은?'), null);
});

test('validate.mjs normalizes examItemJson, sorts numeric choices ascending, and lints properly', () => {
  const raw = {
    title: '주머니 공 뽑기 확률',
    conceptTag: '비복원 추출 확률',
    difficulty: 'same',
    responseKind: 'multiple-choice',
    prompt: '그림과 같이 흰 공 $3$개와 검은 공 $5$개가 들어 있는 주머니에서 차례로 두 공을 꺼낼 때, 모두 흰 공일 확률은? [3점]',
    box: null,
    points: 3,
    choices: [
      { id: '1', text: '$\\frac{3}{14}$' },
      { id: '2', text: '$\\frac{3}{28}$' },
      { id: '3', text: '$\\frac{9}{64}$' },
      { id: '4', text: '$\\frac{1}{7}$' },
      { id: '5', text: '$\\frac{5}{28}$' },
    ],
    answer: { choiceId: '2', canonical: '$\\frac{3}{28}$', acceptable: [] },
    hint: '첫 번째 공을 꺼낸 뒤 주머니에 남은 공은 $7$개입니다.',
    explanation: '비복원 추출이므로 $\\frac{3}{8}\\times\\frac{2}{7}=\\frac{3}{28}$입니다.',
    analysis: { strategy: '단계별 조건부 확률을 곱한다.', commonMistake: '두 번째 분모를 그대로 $8$로 두기 쉽다.' },
    solutionSteps: ['첫 번째에 흰 공을 뽑을 확률은 $\\frac{3}{8}$이다.', '두 번째에도 흰 공을 뽑을 확률은 $\\frac{2}{7}$이므로 곱하면 $\\frac{3}{28}$이다.'],
    keptCondition: '비복원 추출 구조 유지',
    checkExpr: '(3/8)*(2/7)',
    figureText: '',
    figure: null,
    illustrationPlan: {
      needed: true,
      required: false,
      comprehensionGoal: '꺼낸 공을 다시 넣지 않는 비복원 추출 상황을 이해시킨다.',
      mustShow: ['주머니 옆에 꺼내 놓은 첫 번째 공', '주머니 속 흰 공과 검은 공의 구분'],
      mustHide: ['최종 확률 계산 결과', '수형도'],
      scene: 'Two Korean middle school students beside a desk with an open cloth pouch showing exactly 3 white balls and exactly 5 solid black balls.',
      allowedText: '',
      alt: '주머니 속 흰 공 3개와 검은 공 5개를 보고 있는 두 학생',
    },
  };

  const { item, illustrationPlan, figureErrors } = normalizeExamItem(raw, {
    difficulty: 'same',
    responseKind: 'multiple-choice',
    includePoints: true,
  });
  assert.equal(figureErrors.length, 0);
  assert.equal(item.prompt.endsWith('[3점]'), false);
  assert.equal(item.points, 3);
  // Ascending order: 3/28 (0.107) < 9/64 (0.1406) < 1/7 (0.1428) < 5/28 (0.178) < 3/14 (0.214)
  assert.equal(item.choices[0].text, '$\\frac{3}{28}$');
  assert.equal(item.answer.choiceId, '1');
  assert.equal(item.answer.canonical, '$\\frac{3}{28}$');
  assert.ok(illustrationPlan && illustrationPlan.needed === true && illustrationPlan.required === false);
  assert.equal(illustrationPlan.comprehensionGoal, '꺼낸 공을 다시 넣지 않는 비복원 추출 상황을 이해시킨다.');
  assert.deepEqual(illustrationPlan.mustShow, ['주머니 옆에 꺼내 놓은 첫 번째 공', '주머니 속 흰 공과 검은 공의 구분']);
  assert.deepEqual(illustrationPlan.mustHide, ['최종 확률 계산 결과', '수형도']);
  assert.deepEqual(lintExamItem(item, { illustrationPlan }), []);
  // AllowedText leaking an unstated standalone answer number must be caught by lintExamItem
  const leakedLint = lintExamItem(
    { ...item, prompt: '주머니에 흰 공 $x$개와 검은 공 $3$개가 있다. $x$의 값은?', responseKind: 'math-input', choices: [], answer: { choiceId: '', canonical: '$7$', acceptable: ['7'] } },
    { requireFiveChoices: false, illustrationPlan: { ...illustrationPlan, allowedText: '7' } },
  );
  assert.ok(leakedLint.some(msg => msg.includes('allowedText')));
  assert.equal(answersLocallyEqual('\\frac{3}{28}', '3/28'), true);
});

test('config.mjs refuses Supabase keys in config and secret file, and defaults pollMs to 3000', () => {
  const cfg = resolveConfig({}, {});
  assert.equal(cfg.pollMs, 3000);
  assert.equal(cfg.models.author, 'claude-opus-5-5');
  assert.equal(cfg.models.fallback, 'claude-sonnet-5-5');
  assert.throws(() => resolveConfig({ serviceRoleKey: 'sb_secret_abc' }, {}), ConfigError);

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'baeum-liw-cfg-'));
  try {
    const badSecret = path.join(tmp, 'bad-secret');
    writeFileSync(badSecret, 'sb_secret_1234567890123456789012345678901234567890\n', { mode: 0o600 });
    assert.throws(() => readWorkerSecret(badSecret), ConfigError);

    const goodSecret = path.join(tmp, 'good-secret');
    writeFileSync(goodSecret, 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA7bC9dE\n', { mode: 0o600 });
    chmodSync(goodSecret, 0o600);
    assert.equal(readWorkerSecret(goodSecret), 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA7bC9dE');

    assert.doesNotThrow(() => validateConfig({
      ...cfg,
      endpoint: 'https://re.atimath.app/api/local-worker',
      workerId: 'macmini-1',
      secretFile: goodSecret,
    }, { network: true }));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('log.mjs strictly redacts Korean problem text and secrets', () => {
  const lines = [];
  const log = createLogger({ write: line => lines.push(JSON.parse(line)) });
  log('job_done', {
    jobId: 'job-123',
    model: 'local:claude-opus-5-5+gptimage2',
    prompt: '흰 공 3개와 검은 공 5개가 있다',
    secret: 'sk-ant-1234567890123456789012345678901234567890123456',
    ms: 1420,
  });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].jobId, 'job-123');
  assert.equal(lines[0].model, 'local:claude-opus-5-5+gptimage2');
  assert.equal(lines[0].prompt, '[redacted]');
  assert.equal(lines[0].secret, '[redacted]');
  assert.equal(lines[0].ms, 1420);
});

test('pipeline.mjs runs full reconstruct -> verify -> illustration -> vision QA retry -> upload, plus cloud fallback & optional detach', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'baeum-liw-pipe-'));
  const cfg = withRuntime(resolveConfig({
    image: { enabled: true, bridge: '/fake/gptimage2_codex.py', styleRef: path.join(TOOL_DIR, 'assets', 'g3A_11i.png') },
  }, {}));
  const guidelines = loadGuidelines(TOOL_DIR);

  const sampleItem = {
    title: '주머니 공 뽑기 확률',
    conceptTag: '비복원 추출',
    difficulty: 'same',
    responseKind: 'multiple-choice',
    prompt: '그림과 같이 흰 공 $2$개와 검은 공 $3$개가 들어 있는 주머니에서 차례로 공을 $2$개 꺼낼 때, 모두 흰 공일 확률은?',
    box: null,
    points: null,
    choices: [
      { id: '1', text: '$\\frac{1}{10}$' },
      { id: '2', text: '$\\frac{4}{25}$' },
      { id: '3', text: '$\\frac{1}{5}$' },
      { id: '4', text: '$\\frac{3}{10}$' },
      { id: '5', text: '$\\frac{2}{5}$' },
    ],
    answer: { choiceId: '1', canonical: '$\\frac{1}{10}$', acceptable: [] },
    hint: '꺼낸 공은 다시 넣지 않습니다.',
    explanation: '$\\frac{2}{5}\\times\\frac{1}{4}=\\frac{1}{10}$입니다.',
    analysis: { strategy: '비복원 추출 곱셈법칙', commonMistake: '복원 추출로 착각하기 쉽다.' },
    solutionSteps: ['첫 공이 흰 공일 확률은 $\\frac{2}{5}$이다.', '두 번째도 흰 공일 확률은 $\\frac{1}{4}$이므로 $\\frac{1}{10}$이다.'],
    distractorRationale: ['정답', '복원 추출', '단순 나눗셈', '흰/검 혼동', '첫 확률만 계산'],
    keptCondition: '비복원 추출 유지',
    checkExpr: '(2/5)*(1/4)',
    figureText: '',
    figure: null,
    illustrationPlan: {
      needed: true,
      required: false,
      comprehensionGoal: '꺼낸 공을 다시 넣지 않고 차례로 두 번 뽑는 비복원 추출 규칙을 이해시킨다.',
      mustShow: ['Student setting the first drawn ball aside instead of returning it', 'Cloth bag with 2 white and 3 black balls'],
      mustHide: ['Final probability 1/10', 'Tree diagram'],
      scene: 'A cloth bag open on a classroom table with exactly 2 white balls and exactly 3 solid black balls clearly separated.',
      allowedText: '',
      alt: '흰 공 2개와 검은 공 3개가 들어 있는 주머니',
    },
  };

  let reviewCalls = 0;
  let imageCalls = 0;
  const capturedImagePrompts = [];
  const capturedReviewPrompts = [];
  const stubRun = async (cmd, args, opts) => {
    if (cmd === cfg.claudeBin) {
      const schemaIdx = args.indexOf('--json-schema');
      const schema = JSON.parse(args[schemaIdx + 1]);
      if (schema.required.includes('items')) {
        return { code: 0, stdout: JSON.stringify({ structured_output: { original: '원본 확률 문제', items: [sampleItem] } }), stderr: '', timedOut: false, aborted: false };
      }
      if (schema.required.includes('solvedChoiceId')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            structured_output: { solution: '2/5 * 1/4 = 1/10', solvedAnswer: '1/10', solvedChoiceId: '1', correctChoiceIds: ['1'], wellPosed: true, issues: [] },
          }),
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      }
      if (schema.required.includes('ok')) {
        reviewCalls++;
        capturedReviewPrompts.push(String(opts?.input ?? ''));
        // First vision pass rejects, second pass approves (tests A4 max 1 retry!)
        const verdict = reviewCalls === 1 ? { ok: false, issues: ['Draw exact count of 2 white balls'] } : { ok: true, issues: [] };
        return { code: 0, stdout: JSON.stringify({ structured_output: verdict }), stderr: '', timedOut: false, aborted: false };
      }
    }
    if (cmd === cfg.image.python) {
      imageCalls++;
      const outIdx = args.indexOf('--output');
      const promptIdx = args.indexOf('--prompt');
      if (promptIdx >= 0) capturedImagePrompts.push(args[promptIdx + 1] ?? '');
      // Verify --image g3A_11i.png was passed!
      assert.ok(args.includes('--image'));
      writeFileSync(args[outIdx + 1], Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
      return { code: 0, stdout: '{"ok":true}', stderr: '', timedOut: false, aborted: false };
    }
    if (cmd === cfg.magickBin) {
      if (args[0] === 'identify') {
        return { code: 0, stdout: '900 600\n', stderr: '', timedOut: false, aborted: false };
      }
      const outFile = args[args.length - 1];
      writeFileSync(outFile, Buffer.from('FAKEWEBP_OR_PNG_DATA'));
      return { code: 0, stdout: '', stderr: '', timedOut: false, aborted: false };
    }
    throw new Error(`unexpected cmd: ${cmd}`);
  };

  try {
    const job = parseJob({
      id: 'job-001',
      teacherId: 'teacher-1',
      kind: 'reconstruct',
      leaseToken: 'lease-token-12345678',
      leaseSeconds: 300,
      payload: { unitLabel: '확률', originalProblem: '주머니 공 뽑기', difficulty: 'same', responseKind: 'multiple-choice', count: 1, caseId: 'case-1' },
    });

    const uploadedCalls = [];
    const res = await runJob({
      job,
      cfg,
      run: stubRun,
      guidelines,
      capabilities: { text: 'claude-opus-5-5', image: true, styleRef: true },
      workDir: path.join(tmp, 'run1'),
      uploadIllustration: async req => {
        uploadedCalls.push(req);
        return { id: '11111111-1111-4111-8111-111111111111', alt: req.alt, width: req.width, height: req.height, mimeType: req.mimeType, prompt: req.prompt, source: 'local-gpt-image-2' };
      },
    });

    assert.equal(imageCalls, 2);
    assert.equal(reviewCalls, 2);
    assert.match(capturedImagePrompts[0], /Comprehension goal/);
    assert.match(capturedImagePrompts[0], /SPOILER-FREE CONCEALMENT/);
    assert.match(capturedReviewPrompts[0], /\[이해 목표/);
    assert.match(capturedReviewPrompts[0], /\[절대 드러내지 말아야 할 미지수·결과 스포일러/);
    assert.equal(uploadedCalls.length, 1);
    assert.equal(res.model, 'local:claude-opus-5-5+gptimage2');
    assert.equal(res.result.items[0].illustration.id, '11111111-1111-4111-8111-111111111111');
    assert.equal(res.result.items[0].illustrationNeedsCloud, undefined);

    // Case 2: Bridge unavailable -> seamless cloud fallback (`illustrationNeedsCloud: true`)
    const resCloud = await runJob({
      job,
      cfg,
      run: stubRun,
      guidelines,
      capabilities: { text: 'claude-opus-5-5', image: false, styleRef: true },
      imageState: createImageState({ capabilities: { image: false }, cooldownMs: 60_000 }),
      workDir: path.join(tmp, 'run2'),
    });
    assert.equal(resCloud.result.items[0].illustration, null);
    assert.equal(resCloud.result.items[0].illustrationNeedsCloud, true);
    assert.equal(resCloud.result.items[0].illustrationPlan.needed, true);

    // Case 3: Vision QA rejects twice on optional illustration -> cleanly detaches "그림과 같이"
    const alwaysRejectRun = async (cmd, args) => {
      if (cmd === cfg.claudeBin) {
        const schema = JSON.parse(args[args.indexOf('--json-schema') + 1]);
        if (schema.required.includes('ok')) {
          return { code: 0, stdout: JSON.stringify({ structured_output: { ok: false, issues: ['Stray Hangul detected'] } }), stderr: '', timedOut: false, aborted: false };
        }
      }
      return stubRun(cmd, args);
    };
    const resDetached = await runJob({
      job,
      cfg,
      run: alwaysRejectRun,
      guidelines,
      capabilities: { text: 'claude-opus-5-5', image: true, styleRef: true },
      workDir: path.join(tmp, 'run3'),
    });
    assert.equal(resDetached.result.items[0].illustration, null);
    assert.equal(resDetached.result.items[0].illustrationNeedsCloud, undefined);
    assert.equal(resDetached.result.items[0].prompt.startsWith('흰 공'), true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('worker.mjs client sends exact X-Baeum-Local-Worker-Key header and hits heartbeat/claim/finish endpoints', async () => {
  const requests = [];
  const fetchImpl = async (url, opts) => {
    requests.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
    if (url.endsWith('/heartbeat')) return { status: 200, json: async () => ({ ok: true }) };
    if (url.endsWith('/claim')) return { status: 200, json: async () => ({ enabled: true, job: null }) };
    return { status: 200, json: async () => ({ ok: true }) };
  };
  const cfg = withRuntime(resolveConfig({
    endpoint: 'http://127.0.0.1:8787/api/local-worker',
    workerId: 'test-worker',
    pollMs: 3000,
  }, {}));

  const stats = await runWorker({
    cfg,
    secret: 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA7bC9dE',
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
    log: () => {},
    guidelines: loadGuidelines(TOOL_DIR),
    capabilities: { text: 'claude-opus-5-5', image: true, styleRef: true },
    fetchImpl,
  }, { once: true });

  assert.equal(stats.heartbeats, 1);
  assert.equal(stats.claims, 1);
  assert.equal(requests[0].url, 'http://127.0.0.1:8787/api/local-worker/heartbeat');
  assert.equal(requests[0].headers['X-Baeum-Local-Worker-Key'], 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA7bC9dE');
  assert.deepEqual(requests[0].body.capabilities, { text: 'claude-opus-5-5', image: true, styleRef: true });
  assert.equal(requests[1].url, 'http://127.0.0.1:8787/api/local-worker/claim');
  assert.equal(requests[1].body.leaseSeconds, 300);
});

test('pipeline.mjs supports revise-item and redraw-figure (drawMode=figure and drawMode=illustration)', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'baeum-liw-rev-'));
  const cfg = withRuntime(resolveConfig({
    image: { enabled: true, bridge: '/fake/gptimage2_codex.py', styleRef: path.join(TOOL_DIR, 'assets', 'g3A_11i.png') },
  }, {}));
  const guidelines = loadGuidelines(TOOL_DIR);

  const sampleFigure = {
    kind: 'geometry',
    caption: '직각삼각형 ABC에서 AC=6, BC=8, AB=x',
    axes: { xMin: 0, xMax: 0, yMin: 0, yMax: 0, xStep: 0, yStep: 0, xName: '', yName: '', equal: false, grid: false },
    points: [
      { name: 'C', rule: 'xy', refs: [], values: [0, 0], mark: 'none', label: 'C' },
      { name: 'B', rule: 'xy', refs: [], values: [8, 0], mark: 'none', label: 'B' },
      { name: 'A', rule: 'xy', refs: [], values: [0, 6], mark: 'none', label: 'A' },
    ],
    functions: [],
    items: [
      { type: 'polygon', refs: ['A', 'B', 'C'], values: [], text: '', style: 'solid' },
      { type: 'right-angle', refs: ['A', 'C', 'B'], values: [], text: '', style: 'solid' },
      { type: 'length', refs: ['A', 'C'], values: [], text: '6', style: 'solid' },
      { type: 'length', refs: ['C', 'B'], values: [], text: '8', style: 'solid' },
      { type: 'length', refs: ['A', 'B'], values: [], text: 'x', style: 'solid' },
    ],
    checks: [{ type: 'len', refs: ['A', 'C'], values: [6] }],
  };

  const stubRun = async (cmd, args) => {
    if (cmd === cfg.claudeBin) {
      const schema = JSON.parse(args[args.indexOf('--json-schema') + 1]);
      if (schema.required.includes('keepFigure')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            structured_output: {
              keepFigure: false,
              keepIllustration: false,
              item: {
                title: '직각삼각형 빗변 길이',
                conceptTag: '피타고라스 정리',
                difficulty: 'same',
                responseKind: 'math-input',
                prompt: '그림과 같이 $\\angle \\mathrm{C}=90^\\circ$인 직각삼각형 $\\mathrm{ABC}$에서 $\\overline{\\mathrm{AC}}=6$, $\\overline{\\mathrm{BC}}=8$일 때, $\\overline{\\mathrm{AB}}=x$의 값을 구하시오.',
                box: null,
                points: null,
                choices: [],
                answer: { choiceId: '', canonical: '$10$', acceptable: ['10'] },
                hint: '피타고라스 정리를 적용하세요.',
                explanation: '$\\sqrt{6^2+8^2}=10$입니다.',
                analysis: { strategy: '직각삼각형 세 변 관계', commonMistake: '제곱근을 씌우지 않기 쉽다.' },
                solutionSteps: ['$x^2=6^2+8^2=100$', '$x>0$이므로 $x=10$이다.'],
                distractorRationale: [],
                keptCondition: '수치를 6, 8로 변경',
                checkExpr: '',
                figureText: '',
                figure: sampleFigure,
                illustrationPlan: null,
              },
            },
          }),
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      }
      if (schema.required.includes('solvedChoiceId')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            structured_output: { solution: 'sqrt(36+64)=10', solvedAnswer: '10', solvedChoiceId: '', correctChoiceIds: [], wellPosed: true, issues: [] },
          }),
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      }
      if (schema.required.includes('mode')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            structured_output: { mode: 'figure', figure: sampleFigure, illustrationPlan: null, note: '' },
          }),
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      }
    }
    throw new Error(`unexpected cmd: ${cmd}`);
  };

  try {
    const reviseJob = parseJob({
      id: 'job-rev-1',
      teacherId: 'teacher-1',
      kind: 'revise-item',
      leaseToken: 'lease-token-revise-1234',
      leaseSeconds: 300,
      payload: {
        unitLabel: '피타고라스 정리',
        teacherRequest: '변의 길이를 6과 8로 바꿔 주세요.',
        item: {
          title: '직각삼각형',
          difficulty: 'same',
          responseKind: 'math-input',
          prompt: '직각삼각형에서 두 변이 3과 4일 때 빗변은?',
          answer: { choiceId: '', canonical: '$5$', acceptable: ['5'] },
          points: 4,
          figure: null,
        },
      },
    });
    const revRes = await runJob({
      job: reviseJob,
      cfg,
      run: stubRun,
      guidelines,
      capabilities: { text: 'claude-opus-5-5', image: true, styleRef: true },
      workDir: path.join(tmp, 'rev'),
    });
    assert.equal(revRes.result.item.points, 4);
    assert.equal(revRes.result.item.figure.schemaVersion, 'ati-figure/1');
    assert.equal(revRes.result.item.illustration, null);

    const redrawJob = parseJob({
      id: 'job-redraw-1',
      teacherId: 'teacher-1',
      kind: 'redraw-figure',
      leaseToken: 'lease-token-redraw-1234',
      leaseSeconds: 300,
      payload: {
        unitLabel: '피타고라스 정리',
        difficulty: 'same',
        drawMode: 'figure',
        prompt: '직각삼각형 ABC에서 AC=6, BC=8일 때 AB=x의 값은?',
        answer: { canonical: '$10$' },
      },
    });
    const redrawRes = await runJob({
      job: redrawJob,
      cfg,
      run: stubRun,
      guidelines,
      capabilities: { text: 'claude-opus-5-5', image: true, styleRef: true },
      workDir: path.join(tmp, 'redraw'),
    });
    assert.equal(redrawRes.result.figure.schemaVersion, 'ati-figure/1');
    assert.equal(redrawRes.result.illustration, null);
    assert.equal(redrawRes.result.illustrationNeedsCloud, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
