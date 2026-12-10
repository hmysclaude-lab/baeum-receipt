import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleAiRoute } from '../worker/routes/ai.ts';
import { handlePhotosRoute } from '../worker/routes/photos.ts';
import { pickStudentSafeSnapshot } from '../worker/routes/receipts.ts';
import { buildAtiSlides, type AtiSourceReceipt } from '../worker/ati/slides.ts';
import { PROMPT_FIGURE_EXEMPLAR, PROMPT_GEOMETRY_EXEMPLAR } from '../worker/ai/prompts.ts';
import { completeFigureDraft } from '../src/lib/figure/draft.ts';
import { splitStemChoices } from '../src/components/exam/ExamItem.tsx';
import { choiceLayout, choiceMark } from '../src/components/exam/ExamItem.tsx';
import { gateFigure } from '../src/lib/figure/gate.ts';
import type { WorkerEnv } from '../worker/env.ts';

afterEach(() => vi.restoreAllMocks());

const TEACHER = '3b42e3ba-f94b-48c6-b78b-22fdd6bc4b11';
const env = {
  ASSETS: {} as Fetcher,
  SUPABASE_URL: 'https://test.supabase.co',
  SUPABASE_ANON_KEY: 'anon',
  SUPABASE_SERVICE_ROLE_KEY: 'service',
  ANTHROPIC_API_KEY: 'sk-ant-test-ok',
} as WorkerEnv;
const FIG = (() => {
  const g = gateFigure(PROMPT_FIGURE_EXEMPLAR);
  if (!g.ok) throw new Error('exemplar');
  return g.spec;
})();
const BAD_FIG = { ...PROMPT_FIGURE_EXEMPLAR, points: PROMPT_FIGURE_EXEMPLAR.points.map((p) => (p.name === 'A' ? { ...p, values: [3, 0] } : p)) };

/** Auth, metering and one AI answer per call (in order); returns the prompts the model was sent. */
function mockAi(answers: unknown[]) {
  const prompts: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.includes('/auth/v1/user')) {
      return Response.json({ id: TEACHER, email: 't@school.kr', email_confirmed_at: '2026-12-09T00:00:00Z', app_metadata: { role: 'teacher' } });
    }
    if (url.includes('/rest/v1/rpc/reserve_ai_slot')) return Response.json('22222222-3333-4444-8555-666666666666');
    if (url.includes('api.anthropic.com')) {
      const body = JSON.parse(String(init?.body || '{}')) as { messages?: Array<{ content: unknown }> };
      prompts.push(JSON.stringify(body.messages ?? []));
      const answer = answers.shift() ?? {};
      return Response.json({ model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(answer) }], usage: { input_tokens: 10, output_tokens: 10 } });
    }
    if (url.includes('/rest/v1/ai_usage_ledger')) return new Response(null, { status: 204 });
    return new Response('[]', { status: 200 });
  });
  return prompts;
}
const ai = (path: string, body: unknown) =>
  handleAiRoute(
    new Request(`https://example.com/api/ai${path}`, { method: 'POST', headers: { Authorization: 'Bearer jwt', 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    env,
    path,
    () => undefined,
  );
const PHOTO = { base64: btoa(String.fromCharCode(0xff, 0xd8, 0xff, ...new Array(64).fill(1))), mimeType: 'image/jpeg' };

describe('AI reads the problem from a photo and it is kept (S and E)', () => {
  it('returns what it read, with the figure only when it passes the gate', async () => {
    mockAi([{ problemSummary: '요약', steps: [], prereq: [], questions: [], sourceProblem: { text: '그림과 같이 $x$의 값은?', figure: PROMPT_FIGURE_EXEMPLAR, figureText: '' } }]);
    const res = (await (await ai('/scan', { problem: '', image: PHOTO })).json()) as { result: { sourceProblem: Record<string, unknown> } };
    expect(res.result.sourceProblem).toMatchObject({ text: '그림과 같이 $x$의 값은?', figure: FIG });

    mockAi([{ transcript: '', sourceProblem: { text: '풀이 사진 속 문제', figure: BAD_FIG, figureText: '' } }]);
    const bad = (await (await ai('/express', { problem: '', image: PHOTO })).json()) as { result: { sourceProblem: Record<string, unknown> } };
    expect(bad.result.sourceProblem).toMatchObject({ text: '풀이 사진 속 문제', figure: null });
    expect(String(bad.result.sourceProblem.figureNote)).toMatch(/그림으로 옮기지 못했어요/);
  });

  it('keeps nothing when no photo was sent (the model would be making it up)', async () => {
    mockAi([{ problemSummary: '요약', steps: [], prereq: [], questions: [], sourceProblem: { text: '지어낸 문제', figure: null, figureText: '' } }]);
    const res = (await (await ai('/scan', { problem: '선생님이 쓴 문제' })).json()) as { result: { sourceProblem: unknown } };
    expect(res.result.sourceProblem).toBeNull();
  });

  it('asks for the printed problem in the prompt, with the figure rules', async () => {
    const prompts = mockAi([{ problemSummary: '', steps: [], prereq: [], questions: [] }]);
    await ai('/scan', { problem: '', image: PHOTO });
    expect(prompts[0]).toContain('sourceProblem');
    expect(prompts[0]).toContain('ati-figure/1');
  });
});

describe('variants: 수능 style, numbers only, figures that follow the numbers', () => {
  const item = (over: Record<string, unknown> = {}) => ({
    title: 't', conceptTag: 'c', difficulty: 'numbers', responseKind: 'multiple-choice', prompt: '그림과 같이 두 점 A, B에 대하여 삼각형 OAB의 넓이는?',
    choices: [1, 2, 3, 4, 5].map((n) => ({ id: String(n), text: String(n * 3) })), answer: { choiceId: '3', canonical: '9', acceptable: [] },
    hint: '', explanation: '', analysis: { strategy: '', commonMistake: '' }, solutionSteps: [], keptCondition: '', checkExpr: '', figureText: '', figure: FIG,
    box: { kind: 'conditions', items: ['A는 x축 위의 점', 'B는 y축 위의 점', ' '] }, points: 4, ...over,
  });

  it('accepts the numbers-only kind and sends the original figure with the rule to keep its structure', async () => {
    const prompts = mockAi([{ original: 'o', items: [item()] }]);
    const res = (await (await ai('/reconstruct', { originalProblem: '원본', difficulty: 'numbers', count: 1, originalFigure: PROMPT_FIGURE_EXEMPLAR })).json()) as { result: { items: Array<Record<string, unknown>> } };
    expect(prompts[0]).toContain('[난이도 단계] numbers');
    expect(prompts[0]).toContain('같은 점 이름·items·checks 구조를 그대로');
    expect(prompts[0]).toContain('정확히 5개');
    const [it0] = res.result.items;
    expect(it0.box).toEqual({ kind: 'conditions', items: ['A는 x축 위의 점', 'B는 y축 위의 점'] });
    expect(it0.points).toBe(4);
    expect(it0.figure).toEqual(FIG);
    expect(it0.figureRepair).toBeUndefined();
  });

  it('flags a figure that failed, or is missing where one was expected, for one more try', async () => {
    mockAi([{ original: 'o', items: [item({ figure: BAD_FIG }), item({ figure: null }), item({ responseKind: 'multiple-choice', choices: [{ id: '1', text: '1' }, { id: '2', text: '2' }, { id: '3', text: '3' }, { id: '4', text: '4' }], figure: FIG, points: 9 })] }]);
    const res = (await (await ai('/reconstruct', { originalProblem: '원본', difficulty: 'numbers', count: 3, originalFigure: PROMPT_FIGURE_EXEMPLAR })).json()) as { result: { items: Array<Record<string, any>> } };
    const [failed, missing, four] = res.result.items;
    expect(failed.figure).toBeNull();
    expect(failed.figureRepair.errors.length).toBeGreaterThan(0);
    expect(failed.figureRepair.failed).toBeTruthy();
    expect(missing.figureRepair.errors[0]).toMatch(/그림이 필요/);
    expect(four.checkWarning).toMatch(/보기가 4개/);
    expect(four.points).toBe(3); // 9 is not a 배점: the default for numbers-only
  });

  it('redraws one figure: kept when it passes and does not show the answer', async () => {
    mockAi([{ figure: PROMPT_FIGURE_EXEMPLAR, note: '' }]);
    const ok = (await (await ai('/redraw-figure', { prompt: '삼각형의 넓이는?', difficulty: 'numbers', answer: { canonical: '12' }, errors: ['길이 글자'] })).json()) as { result: Record<string, unknown> };
    expect(ok.result.figure).toEqual(FIG);

    mockAi([{ figure: BAD_FIG, note: '' }]);
    const bad = (await (await ai('/redraw-figure', { prompt: '삼각형의 넓이는?', answer: { canonical: '12' } })).json()) as { result: Record<string, unknown> };
    expect(bad.result.figure).toBeNull();
    expect(String(bad.result.note)).toMatch(/검사를 통과하지 못했어요/);

    // The answer written into the figure (B is labelled with it) is refused.
    const leaking = { ...PROMPT_FIGURE_EXEMPLAR, points: PROMPT_FIGURE_EXEMPLAR.points.map((p) => (p.name === 'B' ? { ...p, label: 'B(0, 6)' } : p)) };
    mockAi([{ figure: leaking, note: '' }]);
    const leak = (await (await ai('/redraw-figure', { prompt: '점 B의 y좌표는?', answer: { canonical: '6' } })).json()) as { result: Record<string, unknown> };
    expect(leak.result.figure).toBeNull();
    expect(String(leak.result.note)).toMatch(/정답이 드러나/);

    expect((await ai('/redraw-figure', { prompt: '  ' })).status).toBe(400);
  });
});

describe('kept photos come back to their own teacher only', () => {
  const PHOTO_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const PATH = `${TEACHER}/scratch/${PHOTO_ID}.jpg`;
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(40).fill(7)]);
  function mockStore(rows: unknown[], object: Response) {
    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/auth/v1/user')) return Response.json({ id: TEACHER, email: 't@school.kr', email_confirmed_at: '2026-12-09T00:00:00Z', app_metadata: { role: 'teacher' } });
      if (url.includes('/rest/v1/case_photos')) return Response.json(rows);
      if (url.includes('/storage/v1/object/')) return object;
      return new Response('[]', { status: 200 });
    });
    return urls;
  }
  const get = (id = PHOTO_ID) => handlePhotosRoute(new Request(`https://example.com/api/photos/${id}`, { headers: { Authorization: 'Bearer jwt' } }), env, `/${id}`);

  it('serves the image with no caching, asking only for the teacher’s unexpired, undeleted photo', async () => {
    const urls = mockStore([{ id: PHOTO_ID, storage_path: PATH, mime_type: 'image/jpeg', expires_at: '2026-12-24T00:00:00Z' }], new Response(JPEG));
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/jpeg');
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    expect(res.headers.get('X-Photo-Expires-At')).toBe('2026-12-24T00:00:00Z');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG);
    const lookup = urls.find((u) => u.includes('/rest/v1/case_photos'))!;
    expect(lookup).toContain(`teacher_id=eq.${TEACHER}`);
    expect(lookup).toContain('deleted_at=is.null');
    expect(lookup).toContain('expires_at=gt.');
  });

  it('answers 404 for a photo that is gone or not this teacher’s, and never serves other bytes', async () => {
    mockStore([], new Response(JPEG));
    expect((await get()).status).toBe(404);
    mockStore([{ id: PHOTO_ID, storage_path: `bbbbbbbb-1111-4222-8333-444444444444/scratch/${PHOTO_ID}.jpg`, mime_type: 'image/jpeg', expires_at: '2026-12-24T00:00:00Z' }], new Response(JPEG));
    expect((await get()).status).toBe(404); // a path outside the teacher's folder
    mockStore([{ id: PHOTO_ID, storage_path: PATH, mime_type: 'image/jpeg', expires_at: '2026-12-24T00:00:00Z' }], new Response(new TextEncoder().encode('<html>not an image</html>')));
    expect((await get()).status).toBe(502);
    expect((await get('not-a-uuid')).status).toBe(400);
  });
});

describe('receipts and ATIMATH slides carry the exam item', () => {
  const base = { serialNo: 'S-1', stage: 'scan', issuedAt: '2026-12-10', studentLabel: '7번', unitLabel: 'u', title: '질문 영수증', badgeText: 'S', badgeColor: '#000', totalCount: 1, totalLabel: '문항' };

  it('keeps the core problem’s figure and the variant’s box and points, checked by the server', () => {
    const snap = pickStudentSafeSnapshot({
      ...base,
      problemText: '그림과 같이',
      problemFigure: PROMPT_FIGURE_EXEMPLAR,
      problemFigurePresentation: { labelOffsets: { 'point:A': { dx: 4, dy: 0 } }, annotations: [], lockedLabels: [], hiddenLabels: [] },
      reconstructedItem: { title: 't', difficultyLabel: '숫자 바꾼 문제', prompt: '값은?', box: { kind: 'statements', items: ['가', '', '나'] }, points: 3, figure: BAD_FIG },
    });
    expect(snap?.problemFigure).toEqual(FIG);
    expect(snap?.problemFigurePresentation).toBeTruthy();
    expect(snap?.reconstructedItem).toMatchObject({ box: { kind: 'statements', items: ['가', '나'] }, points: 3, figure: null });
    const odd = pickStudentSafeSnapshot({ ...base, problemFigure: BAD_FIG, problemFigureText: '정육면체', reconstructedItem: { title: 't', difficultyLabel: 'd', prompt: 'p', points: 7, box: { kind: 'other', items: ['x'] } } });
    expect(odd?.problemFigure).toBeUndefined();
    expect(odd?.problemFigureText).toBe('정육면체');
    expect(odd?.reconstructedItem && 'points' in odd.reconstructedItem).toBe(false);
    expect(odd?.reconstructedItem && 'box' in odd.reconstructedItem).toBe(false);
  });

  it('sends the conditions box as text and the core problem’s figure to ATIMATH', () => {
    const src = (id: string, snapshot: Record<string, unknown>, notes: Record<string, string>): AtiSourceReceipt => ({ id, createdAt: `2026-12-10T0${id}:00:00Z`, snapshot, answerKey: null, notes }) as AtiSourceReceipt;
    const { slides } = buildAtiSlides([
      src('1', { problemText: '그림과 같이', problemFigure: PROMPT_FIGURE_EXEMPLAR }, { problem: 'problem' }),
      src('2', { reconstructedItem: { prompt: '옳은 것만을 있는 대로 고른 것은?', box: { kind: 'statements', items: ['a>0', 'b<0'] } } }, { reconstructed: 'variant:1111111111111111' }),
    ]);
    expect(slides[0].blocks.map((b) => b.kind)).toEqual(['text', 'figure', 'answer']);
    expect(slides[1].blocks[1]).toEqual({ kind: 'text', content: '<보기>\nㄱ. a>0\nㄴ. b<0' });
  });
});

describe('figures a model writes (found on a real run with Claude, 2026-12-11)', () => {
  // Exactly what the model returned for a numbers-only variant: a correct right triangle, with the keys that do
  // not apply to a plane figure (axes, functions) left out. The gate refused it for the missing axes.
  const MODEL_TRIANGLE = {
    schemaVersion: 'ati-figure/1',
    kind: 'geometry',
    caption: '∠C = 90°인 직각삼각형 ABC',
    points: [
      { name: 'C', rule: 'xy', refs: [], values: [0, 0], mark: 'dot', label: 'C' },
      { name: 'B', rule: 'xy', refs: [], values: [8, 0], mark: 'dot', label: 'B' },
      { name: 'A', rule: 'xy', refs: [], values: [0, 6], mark: 'dot', label: 'A' },
    ],
    items: [
      { type: 'polygon', refs: ['A', 'B', 'C'], values: [], text: '', style: 'solid' },
      { type: 'right-angle', refs: ['A', 'C', 'B'], values: [], text: '', style: 'solid' },
      { type: 'length', refs: ['A', 'C'], values: [], text: '6', style: 'solid' },
      { type: 'length', refs: ['C', 'B'], values: [], text: '8', style: 'solid' },
    ],
    checks: [
      { type: 'len', refs: ['A', 'C'], values: [6] },
      { type: 'len', refs: ['C', 'B'], values: [8] },
      { type: 'angle', refs: ['A', 'C', 'B'], values: [90] },
    ],
  };

  it('is completed with what the spec prescribes for "nothing here", then checked as before', () => {
    expect(gateFigure(MODEL_TRIANGLE).ok).toBe(false); // as it came
    const completed = completeFigureDraft(MODEL_TRIANGLE) as Record<string, unknown>;
    expect(gateFigure(completed).ok).toBe(true);
    expect(completed.functions).toEqual([]);
    expect(completed.points).toEqual(MODEL_TRIANGLE.points); // nothing the model wrote is changed
    // Terse entries too: a point with only its name, rule and numbers, an item with only its type and points.
    const terse = { kind: 'geometry', caption: '삼각형', points: [{ name: 'A', rule: 'xy', values: [0, 0] }, { name: 'B', rule: 'xy', values: [4, 0] }, { name: 'C', rule: 'xy', values: [0, 3] }], items: [{ type: 'polygon', refs: ['A', 'B', 'C'] }] };
    expect(gateFigure(completeFigureDraft(terse)).ok).toBe(true);
    // The mathematics is still checked: a length label that contradicts the drawing is refused.
    const wrong = { ...MODEL_TRIANGLE, items: MODEL_TRIANGLE.items.map((i) => (i.text === '8' ? { ...i, text: '9' } : i)), checks: [] };
    expect(gateFigure(completeFigureDraft(wrong)).ok).toBe(false);
    // A graph without its ranges has no honest default and stays refused.
    const { axes: _axes, ...graphNoAxes } = PROMPT_FIGURE_EXEMPLAR;
    expect(gateFigure(completeFigureDraft(graphNoAxes)).ok).toBe(false);
    expect(completeFigureDraft(null)).toBeNull();
  });

  it('keeps that figure on a variant instead of asking for it again', async () => {
    mockAi([{ original: 'o', items: [{ title: 't', conceptTag: 'c', difficulty: 'numbers', responseKind: 'multiple-choice', prompt: '그림과 같이 직각삼각형 ABC에서 선분 AB의 길이는?', choices: [8, 9, 10, 11, 12].map((n, i) => ({ id: String(i + 1), text: String(n) })), answer: { choiceId: '3', canonical: '10', acceptable: [] }, figure: MODEL_TRIANGLE, figureText: '' }] }]);
    const res = (await (await ai('/reconstruct', { originalProblem: '원본', difficulty: 'numbers', count: 1 })).json()) as { result: { items: Array<Record<string, any>> } };
    expect(res.result.items[0].figure?.kind).toBe('geometry');
    expect(res.result.items[0].figureRepair).toBeUndefined();
  });

  it('tells the model how to write a plane figure: ATIMATH’s rules and an example that passes the gate', async () => {
    expect(gateFigure(PROMPT_GEOMETRY_EXEMPLAR).ok).toBe(true);
    const prompts = mockAi([{ original: 'o', items: [] }]);
    await ai('/reconstruct', { originalProblem: '원본', difficulty: 'same', count: 1 });
    expect(prompts[0]).toContain('kind=geometry이면 axes는 모두 0');
    expect(prompts[0]).toContain('유효한 JSON 예시(geometry)');
    expect(prompts[0]).toContain('여덟 개를 **모두** 쓴다');
  });
});

describe('choices written inside a problem read from a photo', () => {
  it('are split off so they can be printed under the figure', () => {
    // What the model read from the test photo on the real run.
    const read = '7. 그림과 같이 $\\angle C = 90^\\circ$ 인 직각삼각형 ABC에서\n$\\overline{AC} = 3$, $\\overline{BC} = 4$일 때, 선분 AB의 길이는?\n① 4\n② 5\n③ 6\n④ 7\n⑤ 8';
    const split = splitStemChoices(read);
    expect(split.stem.endsWith('선분 AB의 길이는?')).toBe(true);
    expect(split.choices.map((c) => c.text)).toEqual(['4', '5', '6', '7', '8']);
    expect(split.choices.map((c) => c.id)).toEqual(['1', '2', '3', '4', '5']);
    // On one line, and with mathematics in the choices.
    expect(splitStemChoices('값은? ① $\\frac{1}{2}$ ② $1$ ③ $\\sqrt{2}$ ④ $2$').choices.map((c) => c.text)).toEqual(['$\\frac{1}{2}$', '$1$', '$\\sqrt{2}$', '$2$']);
  });

  it('leaves the text whole when it is not plainly a list of choices', () => {
    const same = (t: string) => expect(splitStemChoices(t)).toEqual({ stem: t, choices: [] });
    same('일차방정식 $2x+3=7$을 푸시오.');
    same('① 과 ② 를 비교하여 설명하시오.'); // starts with a mark: no stem
    same('그림에서 ①, ② 두 직선의 교점을 구하시오.'); // only two marks
    same('다음 중 옳은 것은? ① 가 ③ 나 ② 다 ④ 라'); // out of order
    same('다음을 구하시오. ① 첫째 줄\n둘째 줄 ② 나 ③ 다 ④ 라'); // a choice of two lines
    same('값 $a ① b$ 는? ② 1 ③ 2 ④ 3'); // the mark is inside mathematics
  });
});

describe('exam layout helpers', () => {
  it('marks choices ①~⑤ by position and lays them out by length', () => {
    expect([0, 1, 4].map(choiceMark)).toEqual(['①', '②', '⑤']);
    expect(choiceLayout([{ text: '$\\frac{1}{2}$' }, { text: '3' }])).toBe('row');
    expect(choiceLayout([{ text: 'ㄱ, ㄴ, ㄷ' }, { text: '$2\\sqrt{3}+\\frac{\\pi}{6}$ 보다 작다' }])).toBe('split');
    expect(choiceLayout([{ text: '삼각형 ABC의 넓이는 사각형 ABCD의 넓이의 절반보다 크다' }])).toBe('list');
  });
});
