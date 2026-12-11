import { connectSsrAiJobs } from './helpers/ssrAiJobs.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { handleAiRoute } from '../worker/routes/ai.ts';
import { handlePhotosRoute } from '../worker/routes/photos.ts';
import { pickStudentSafeSnapshot } from '../worker/routes/receipts.ts';
import { buildAtiSlides, type AtiSourceReceipt } from '../worker/ati/slides.ts';
import { buildReconstructPrompt, PROMPT_FIGURE_EXEMPLAR, PROMPT_GEOMETRY_EXEMPLAR } from '../worker/ai/prompts.ts';
import { completeFigureDraft } from '../src/lib/figure/draft.ts';
import { ExamItem, splitStemChoices } from '../src/components/exam/ExamItem.tsx';
import { choiceLayout, choiceMark } from '../src/components/exam/ExamItem.tsx';
import { ReceiptPaperContent } from '../src/components/ReceiptModal.tsx';
import { ReflectPanel } from '../src/components/hsteps/ReflectPanel.tsx';
import { VariantAuthorEditor } from '../src/components/hsteps/VariantAuthorEditor.tsx';
import { callReconstructAi } from '../src/lib/api.ts';
import * as supabaseMod from '../src/lib/supabase.ts';
import { createBlankCase } from '../src/lib/offlineHsteps.ts';
import { defaultPoints, parseExamPoints, pointsForNewItem, POINTS_OPTIONS, pointsOptionValue, receiptItemFromVariant } from '../src/lib/variant.ts';
import { gateFigure } from '../src/lib/figure/gate.ts';
import { gateAiFigure } from '../src/lib/figure/normalize.ts';
import type { CurriculumCoreData, ReceiptSnapshot, ReconstructedItem, ReflectState, StudentCase, VariantDifficulty } from '../src/types/domain.ts';
import type { WorkerEnv } from '../worker/env.ts';

/**
 * The Astryx buttons and switches a screen rendered, by label, so a test can press them without a browser.
 * The real components still render; only their props are remembered.
 */
const rendered = vi.hoisted(() => ({
  buttons: new Map<string, Record<string, unknown>>(),
  switches: new Map<string, Record<string, unknown>>(),
}));
vi.mock('@astryxdesign/core/Button', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const { createElement: h } = await import('react');
  const Real = real.Button as (props: Record<string, unknown>) => null;
  return { ...real, Button: (props: Record<string, unknown>) => (rendered.buttons.set(String(props.label), props), h(Real, props)) };
});
vi.mock('@astryxdesign/core/Switch', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const { createElement: h } = await import('react');
  const Real = real.Switch as (props: Record<string, unknown>) => null;
  return { ...real, Switch: (props: Record<string, unknown>) => (rendered.switches.set(String(props.label), props), h(Real, props)) };
});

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
/** What the AI routes keep: the same figure through the repairing gate (the origin's second "O" is left to the axes). */
const AI_FIG = (() => {
  const g = gateAiFigure(PROMPT_FIGURE_EXEMPLAR);
  if (!g.ok) throw new Error('exemplar');
  return g.spec;
})();
const BAD_FIG = { ...PROMPT_FIGURE_EXEMPLAR, points: PROMPT_FIGURE_EXEMPLAR.points.map((p) => (p.name === 'A' ? { ...p, values: [3, 0] } : p)) };

/** What the Worker calls: auth (as `teacher`), metering and one AI answer per call (in order). */
function upstream(answers: unknown[], prompts: string[], teacher: string) {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url.includes('/auth/v1/user')) {
      return Response.json({ id: teacher, email: 't@school.kr', email_confirmed_at: '2026-12-09T00:00:00Z', app_metadata: { role: 'teacher' } });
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
  };
}

/**
 * Auth, metering and one AI answer per call (in order); returns the prompts the model was sent.
 * The route allows a teacher 30 calls a minute, so each group of tests signs in as its own teacher.
 */
function mockAi(answers: unknown[], teacher = TEACHER) {
  const prompts: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(upstream(answers, prompts, teacher));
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
    expect(res.result.sourceProblem).toMatchObject({ text: '그림과 같이 $x$의 값은?', figure: AI_FIG });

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
    expect('points' in it0).toBe(false); // 배점 was not asked for: the 4 the model wrote is left out
    expect(it0.figure).toEqual(AI_FIG);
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
    expect(res.result.items.some((it) => 'points' in it)).toBe(false); // nor a default for what is not a 배점 (9)
  });

  it('redraws one figure: kept when it passes and does not show the answer', async () => {
    mockAi([{ figure: PROMPT_FIGURE_EXEMPLAR, note: '' }]);
    const ok = (await (await ai('/redraw-figure', { prompt: '삼각형의 넓이는?', difficulty: 'numbers', answer: { canonical: '12' }, errors: ['길이 글자'] })).json()) as { result: Record<string, unknown> };
    expect(ok.result.figure).toEqual(AI_FIG);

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

  it('tells the model how to write a plane figure: the figure library’s rules and an example that passes the gate', async () => {
    expect(gateFigure(PROMPT_GEOMETRY_EXEMPLAR).ok).toBe(true);
    const prompts = mockAi([{ original: 'o', items: [] }]);
    await ai('/reconstruct', { originalProblem: '원본', difficulty: 'same', count: 1 });
    const text = (JSON.parse(prompts[0]) as Array<{ content: Array<{ type: string; text?: string }> }>)[0].content.find((c) => c.type === 'text')!.text!;
    expect(text).toContain('kind는 geometry(좌표축 없는 평면도형');
    // The keys that hold their default may be left out now: the repairing gate fills them in (axes of a plane figure).
    const example = /^ {3}- 예시\(geometry\): (.+)$/m.exec(text);
    expect(example).not.toBeNull();
    expect(gateAiFigure(JSON.parse(example![1])).ok).toBe(true);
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

// ---------------------------------------------------------------------------------------------------------------
// 배점 ([3점]) is off by default. 「배점 넣기」 (ReflectState.includePoints) turns it on for the items made from then
// on, and the item editor's 배점 choice (없음 · 2점 · 3점 · 4점) adds or removes it on one item.
// ---------------------------------------------------------------------------------------------------------------

/** A variant with no figure to ask for, as a model returns it. */
const plain = (over: Record<string, unknown> = {}) => ({
  title: '일차방정식', conceptTag: '일차방정식', responseKind: 'math-input', prompt: '$2x+3=7$일 때, $x$의 값은?', choices: [],
  answer: { choiceId: '', canonical: '2', acceptable: [] }, hint: '', explanation: '', analysis: { strategy: '', commonMistake: '' },
  solutionSteps: [], keptCondition: '', checkExpr: '', figureText: '', figure: null, box: null, ...over,
});
type RouteItems = { result: { items: Array<Record<string, unknown>> } };
const reconstruct = async (body: Record<string, unknown>) =>
  (await (await ai('/reconstruct', { originalProblem: '원본', difficulty: 'same', count: 1, ...body })).json()) as RouteItems;
const POINTS_RULE = 'points는 배점 2·3·4 중 하나';
const POINTS_KEY = /\\"points\\": [234],/; // the key in the JSON example, as it looks inside the request body

describe('배점: the helpers every screen uses (src/lib/variant.ts)', () => {
  it('reads 2, 3 and 4 as a 배점 and nothing else', () => {
    expect([2, 3, 4, '2', '3', '4', ' 4 ', '3점', '2 점'].map(parseExamPoints)).toEqual([2, 3, 4, 2, 3, 4, 4, 3, 2]);
    for (const not of [0, 1, 5, 9, 3.5, -3, NaN, Infinity, '', ' ', '5', '33', '3.0', '0x3', '3e0', '+3', '[3점]', '삼', null, undefined, true, [3], { points: 3 }]) {
      expect(parseExamPoints(not), JSON.stringify(not) ?? String(not)).toBeUndefined();
    }
  });

  it('gives a new item no 배점 unless 「배점 넣기」 is on, whatever was written for it', () => {
    for (const d of ['numbers', 'same', 'similar', 'harder'] as VariantDifficulty[]) {
      expect(pointsForNewItem(undefined, d)).toBeUndefined();
      expect(pointsForNewItem(false, d, 4)).toBeUndefined();
      expect(pointsForNewItem('true' as unknown as boolean, d, 4)).toBeUndefined(); // only the boolean turns it on
    }
  });

  it('gives a new item what was written when the option is on, or 3 (4 for the harder kind)', () => {
    expect((['numbers', 'same', 'similar', 'harder'] as VariantDifficulty[]).map((d) => pointsForNewItem(true, d))).toEqual([3, 3, 3, 4]);
    expect((['numbers', 'same', 'similar', 'harder'] as VariantDifficulty[]).map(defaultPoints)).toEqual([3, 3, 3, 4]);
    expect(pointsForNewItem(true, 'harder', 2)).toBe(2);
    expect(pointsForNewItem(true, 'same', '4')).toBe(4);
    expect(pointsForNewItem(true, 'same', 9)).toBe(3); // 9 is not a 배점
    expect(pointsForNewItem(true, 'harder', '')).toBe(4);
  });

  it('offers 없음 first in the editor, and shows an item on 없음 unless it has a 배점 of its own', () => {
    expect(POINTS_OPTIONS.map((o) => [o.value, o.label])).toEqual([['', '없음'], ['2', '2점'], ['3', '3점'], ['4', '4점']]);
    expect([undefined, null, 0, 7, '', 2, 3, 4].map(pointsOptionValue)).toEqual(['', '', '', '', '', '2', '3', '4']);
    // Choosing an option stores exactly that: 없음 removes the 배점, the others set it.
    expect(POINTS_OPTIONS.map((o) => parseExamPoints(o.value))).toEqual([undefined, 2, 3, 4]);
    for (const o of POINTS_OPTIONS) expect(pointsOptionValue(parseExamPoints(o.value))).toBe(o.value);
  });
});

describe('배점: POST /api/ai/reconstruct', () => {
  const T = '5c1f0a52-7a0e-4a6b-9a55-0d2f3b6c7e01';

  it('asks for no points by default and returns none, even when the model wrote them', async () => {
    const prompts = mockAi([{ original: 'o', items: [plain({ points: 4 }), plain({ points: '3' }), plain()] }], T);
    const res = await reconstruct({ count: 3 });
    expect(res.result.items).toHaveLength(3);
    for (const it0 of res.result.items) expect('points' in it0).toBe(false);
    expect(prompts[0]).not.toContain(POINTS_RULE);
    expect(prompts[0]).not.toMatch(POINTS_KEY);
    expect(prompts[0]).toContain('배점은 매기지 않는다');
    expect(res.result.items[0].prompt).toBe('$2x+3=7$일 때, $x$의 값은?'); // the rest of the item is as before
  });

  it('is on only for includePoints: true', async () => {
    for (const off of [false, 'true', 1, null, {}]) {
      const prompts = mockAi([{ original: 'o', items: [plain({ points: 4 })] }], T);
      const res = await reconstruct({ includePoints: off });
      expect('points' in res.result.items[0], JSON.stringify(off)).toBe(false);
      expect(prompts[0]).not.toContain(POINTS_RULE);
    }
  });

  it('asks for 2·3·4 when it is on and keeps what the model wrote', async () => {
    const prompts = mockAi([{ original: 'o', items: [plain({ points: 2 }), plain({ points: 4 }), plain({ points: '3점' })] }], T);
    const res = await reconstruct({ includePoints: true, count: 3 });
    expect(res.result.items.map((it0) => it0.points)).toEqual([2, 4, 3]);
    expect(prompts[0]).toContain(`${POINTS_RULE}(기본 3, 조금 어렵게는 4)`);
    expect(prompts[0]).toMatch(POINTS_KEY);
    expect(prompts[0]).not.toContain('배점은 매기지 않는다');
  });

  it('fills in 3, or 4 for the harder kind, where the model wrote no 배점 while it is on', async () => {
    const answer = () => [{ original: 'o', items: [plain(), plain({ points: 9 }), plain({ points: null }), plain({ points: 'many' })] }];
    mockAi(answer(), T);
    expect((await reconstruct({ includePoints: true, difficulty: 'numbers' })).result.items.map((it0) => it0.points)).toEqual([3, 3, 3, 3]);
    mockAi(answer(), T);
    expect((await reconstruct({ includePoints: true, difficulty: 'harder' })).result.items.map((it0) => it0.points)).toEqual([4, 4, 4, 4]);
  });

  it('reads what the model wrote by the same rule as the client (parseExamPoints), on and off', async () => {
    const written: unknown[] = [2, 3, 4, '2', ' 4 ', '3점', 0, 1, 5, 9, 3.5, '5', '', '3.0', '0x3', 'three', null, true, [3], { v: 3 }];
    for (const difficulty of ['similar', 'harder'] as VariantDifficulty[]) {
      for (const on of [true, false]) {
        mockAi([{ original: 'o', items: [plain(), ...written.map((points) => plain({ points }))] }], T);
        const res = await reconstruct({ includePoints: on, difficulty });
        const want = [undefined, ...written].map((w) => pointsForNewItem(on, difficulty, w));
        expect(res.result.items.map((it0) => it0.points), `${difficulty} ${on}`).toEqual(want);
        expect(res.result.items.every((it0) => 'points' in it0 === on)).toBe(true);
      }
    }
  });

  it('takes a [n점] the model wrote at the end of the stem out of the text: 배점 is printed once, or not at all', async () => {
    const stems = () => [{ original: 'o', items: [
      plain({ prompt: '$2x+3=7$일 때, $x$의 값은? [4점]' }),
      plain({ prompt: '$2x+3=7$일 때, $x$의 값은?  [ 3점 ]\n', points: 2 }),
      plain({ prompt: '배점이 [3점]인 문항의 정답률이 $60\\%$일 때, 평균은?' }),
      plain({ prompt: '$x$의 값은? [5점]' }),
    ] }];
    mockAi(stems(), T);
    const off = await reconstruct({ count: 4 });
    expect(off.result.items.map((it0) => it0.prompt)).toEqual(['$2x+3=7$일 때, $x$의 값은?', '$2x+3=7$일 때, $x$의 값은?', '배점이 [3점]인 문항의 정답률이 $60\\%$일 때, 평균은?', '$x$의 값은? [5점]']);
    expect(off.result.items.some((it0) => 'points' in it0)).toBe(false);

    mockAi(stems(), T);
    const on = await reconstruct({ includePoints: true, count: 4 });
    expect(on.result.items.map((it0) => it0.prompt)).toEqual(off.result.items.map((it0) => it0.prompt));
    expect(on.result.items.map((it0) => it0.points)).toEqual([4, 2, 3, 3]); // the stem's mark, the field over the mark, the default twice
  });

  it('builds the prompt with the points rule and the "points" key only when asked, the example following the kind', () => {
    const base = { unitLabel: '중2 일차방정식', originalProblem: '원본', count: 1, existingSummaries: [] };
    const off = buildReconstructPrompt({ ...base, difficulty: 'same' });
    expect(off).not.toContain(POINTS_RULE);
    expect(off).not.toMatch(/"points": \d/); // ("points":[…] without a space is a figure's list of points)
    expect(buildReconstructPrompt({ ...base, difficulty: 'same', includePoints: false })).toBe(off);
    const on = buildReconstructPrompt({ ...base, difficulty: 'same', includePoints: true });
    expect(on).toContain(POINTS_RULE);
    expect(on).toContain('"box": null,\n      "points": 3,\n      "choices": [],');
    expect(buildReconstructPrompt({ ...base, difficulty: 'harder', includePoints: true })).toContain('"points": 4,');
    // Nothing else in the prompt depends on the option.
    const strip = (t: string) => t.replace(/ points는 배점[^\n]*/, '').replace(/ 배점은 매기지 않는다[^\n]*/, '').replace(/\n      "points": \d,/, '');
    expect(strip(on)).toBe(strip(off));
    for (const p of [on, off]) expect(p).toContain('"[3점]" 같은 표시를 쓰지 않는다'); // the mark never goes in the stem
  });

  it('draws a figure again without any 배점: the redraw request has none and its answer is a figure and a note', async () => {
    const prompts = mockAi([{ figure: PROMPT_FIGURE_EXEMPLAR, note: '', points: 4 }], T);
    const res = (await (await ai('/redraw-figure', { prompt: '삼각형의 넓이는?', difficulty: 'same', answer: { canonical: '12' }, points: 4 })).json()) as { result: Record<string, unknown> };
    expect(Object.keys(res.result).sort()).toEqual(['figure', 'note']);
    expect(res.result.figure).toEqual(AI_FIG);
    expect(prompts[0]).not.toContain('배점');
  });
});

/** The browser's side too: `/api/ai/*` goes to the real route, so a test runs client → Worker → model and back. */
function mockApp(answers: unknown[], teacher: string) {
  const prompts: string[] = [];
  const bodies: Array<Record<string, unknown>> = [];
  const up = upstream(answers, prompts, teacher);
  vi.spyOn(supabaseMod, 'getAccessToken').mockResolvedValue('jwt');
  vi.spyOn(supabaseMod, 'getSupabase').mockReturnValue(null); // signed-in saving is not what is tested here
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (!url.startsWith('/api/ai/')) return up(input, init);
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return handleAiRoute(new Request(`https://example.com${url}`, { method: 'POST', headers: init?.headers, body: String(init?.body) }), env, url.slice('/api/ai'.length), () => undefined);
  });
  return { prompts, bodies };
}

describe('배점: the client asks for it only when the option is on (callReconstructAi)', () => {
  const T = '8d3e6b17-2c4f-4f0a-8b1d-6a9c0e5f7b02';
  const call = (over: Record<string, unknown> = {}) =>
    callReconstructAi({ unitLabel: '중2 일차방정식', originalProblem: '원본', difficulty: 'same', count: 1, existingSummaries: [], ...over });

  it('sends includePoints: false unless told, and builds an item without points', async () => {
    const { bodies, prompts } = mockApp([{ original: 'o', items: [plain({ points: 4 })] }], T);
    const { items } = await call();
    expect(bodies[0].includePoints).toBe(false);
    expect(prompts[0]).not.toContain(POINTS_RULE);
    expect(items).toHaveLength(1);
    expect('points' in items[0]).toBe(false);
    expect(items[0].prompt).toBe('$2x+3=7$일 때, $x$의 값은?');
  });

  it('sends includePoints: true when it is on and keeps the 배점 the Worker settled on', async () => {
    const { bodies, prompts } = mockApp([{ original: 'o', items: [plain({ points: 2 }), plain(), plain({ prompt: '$x$의 값은? [4점]' })] }], T);
    const { items } = await call({ includePoints: true, count: 3 });
    expect(bodies[0].includePoints).toBe(true);
    expect(prompts[0]).toContain(POINTS_RULE);
    expect(items.map((it0) => it0.points)).toEqual([2, 3, 4]);
    expect(items[2].prompt).toBe('$x$의 값은?');
  });

  it('follows the option, not the answer, when an older Worker still sends points or sends none', async () => {
    const older = (items: unknown[]) => {
      vi.spyOn(supabaseMod, 'getAccessToken').mockResolvedValue('jwt');
      vi.spyOn(supabaseMod, 'getSupabase').mockReturnValue(null);
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ result: { original: 'o', items }, meta: { tier: 1, model: 'm' } }));
    };
    older([plain({ points: 4 }), plain({ points: 3 })]);
    expect((await call()).items.some((it0) => 'points' in it0)).toBe(false);
    older([plain(), plain({ points: 9 })]);
    expect((await call({ includePoints: true, difficulty: 'harder' })).items.map((it0) => it0.points)).toEqual([4, 4]);
  });
});

describe('배점: the R screen (ReflectPanel) and the item editor', () => {
  const T = 'b7a94c20-51de-4c83-9f6e-3e1d2c4b5a03';
  const UNIT = { id: 'unit-m2-eq', schoolLevel: 'middle', gradeCode: 'm2', gradeLabel: '중2', shortGrade: '중2', semester: '1', name: '일차방정식', aliases: [], standardIds: [], prereqUnitIds: [], rootQuestion: '' };
  const CORE = {
    version: 't', counts: { courses: 0, standards: 0, contentElements: 0, units: 1, standardLinks: 0, typesTotal: 0, verifiedLinksTotal: 0 },
    courses: [], standards: [], contentElements: [], units: [UNIT], standardLinks: [], bank: {},
  } as unknown as CurriculumCoreData;
  const stored = (over: Partial<ReconstructedItem> = {}): ReconstructedItem => ({
    id: 'item-1', title: '저장된 문항', conceptTag: '일차방정식', difficulty: 'same', responseKind: 'math-input', originalProblem: '원본',
    prompt: '$3x-1=8$일 때, $x$의 값은?', choices: [], answer: { canonical: '3', acceptable: [] }, hint: '', explanation: '',
    analysis: { strategy: '', commonMistake: '' }, solutionSteps: [], ...over,
  });

  /** The R screen as the server renders it for one case, with what its buttons and switches would do. */
  function screen(reflect: Partial<ReflectState> = {}) {
    const blank = createBlankCase(UNIT.id);
    const state: { case: StudentCase } = { case: { ...blank, reflect: { ...blank.reflect, originalProblem: '$2x+3=7$일 때, $x$의 값은?', ...reflect } } };
    connectSsrAiJobs(state);
    rendered.buttons.clear();
    rendered.switches.clear();
    const noop = () => undefined;
    const html = renderToStaticMarkup(
      createElement(ReflectPanel, {
        core: CORE, studentCase: state.case, fallbackPhoto: null, onSelectUnit: noop, onOpenUnitPicker: noop,
        onUpdateCase: (updater) => { state.case = updater(state.case); },
        onIssueReceipt: () => false, onPersonalKeyRequired: noop, onToast: noop,
      }),
    );
    const option = rendered.switches.get('배점 넣기') as { value: boolean; onChange: (checked: boolean) => void } | undefined;
    const press = (label: string) => (rendered.buttons.get(label) as { onClick: () => unknown }).onClick();
    return { state, html, option, press };
  }
  const PRINTED = /\[[234]점\]/;

  it('has 「배점 넣기」 off by default; turning it on or off is kept in the case and touches nothing else', () => {
    const first = screen({ items: [stored({ points: 4 })], selectedItemId: 'item-1' });
    expect(first.html).toContain('배점 넣기');
    expect(first.option?.value).toBe(false);
    expect(first.state.case.reflect.includePoints).toBeUndefined();
    const before = first.state.case.reflect;
    first.option!.onChange(true);
    expect(first.state.case.reflect).toEqual({ ...before, includePoints: true });
    expect(first.state.case.reflect.items[0].points).toBe(4); // items already made are not rewritten

    const on = screen({ ...first.state.case.reflect });
    expect(on.option?.value).toBe(true);
    on.option!.onChange(false);
    expect(on.state.case.reflect.includePoints).toBe(false);
    expect(screen({ ...on.state.case.reflect }).option?.value).toBe(false);
  });

  it('「AI 동형문항 만들기」 makes items without points by default, with points when the option is on', async () => {
    const off = screen();
    const offCall = mockApp([{ original: 'o', items: [plain({ points: 4 })] }], T);
    await off.press('AI 동형문항 만들기');
    expect(offCall.bodies).toHaveLength(1);
    expect(offCall.bodies[0].includePoints).toBe(false);
    expect(off.state.case.reflect.items).toHaveLength(1);
    expect('points' in off.state.case.reflect.items[0]).toBe(false);

    const on = screen({ includePoints: true, difficulty: 'harder', batchCount: 2 });
    const onCall = mockApp([{ original: 'o', items: [plain({ points: 2 }), plain()] }], T);
    await on.press('AI 동형문항 만들기');
    expect(onCall.bodies[0]).toMatchObject({ includePoints: true, difficulty: 'harder', count: 2 });
    expect(on.state.case.reflect.items.map((it0) => it0.points)).toEqual([2, 4]);
  });

  it('「배치 미리 만들기 (4종)」 follows the option for all four kinds', async () => {
    const four = () => [1, 2, 3, 4].map(() => ({ original: 'o', items: [plain()] }));
    const on = screen({ includePoints: true });
    const onCall = mockApp(four(), T);
    on.press('배치 미리 만들기 (4종)');
    await vi.waitFor(() => expect(on.state.case.reflect.items).toHaveLength(4), { timeout: 4_000, interval: 10 });
    expect(onCall.bodies.map((b) => [b.difficulty, b.includePoints])).toEqual([['numbers', true], ['same', true], ['similar', true], ['harder', true]]);
    // Newest first: the harder kind was made last and gets 4, the others 3.
    expect(on.state.case.reflect.items.map((it0) => [it0.difficulty, it0.points])).toEqual([['harder', 4], ['similar', 3], ['same', 3], ['numbers', 3]]);

    const off = screen();
    const offCall = mockApp(four().map((a) => ({ ...a, items: [plain({ points: 4 })] })), T);
    off.press('배치 미리 만들기 (4종)');
    await vi.waitFor(() => expect(off.state.case.reflect.items).toHaveLength(4), { timeout: 4_000, interval: 10 });
    expect(offCall.bodies.map((b) => b.includePoints)).toEqual([false, false, false, false]);
    expect(off.state.case.reflect.items.some((it0) => 'points' in it0)).toBe(false);
  });

  it('「새 문항 직접 저작」 opens a draft without points, or with the default when the option is on', () => {
    const off = screen();
    off.press('새 문항 직접 저작');
    expect(off.state.case.reflect.items).toHaveLength(1);
    expect('points' in off.state.case.reflect.items[0]).toBe(false);

    const on = screen({ includePoints: true });
    on.press('새 문항 직접 저작');
    expect(on.state.case.reflect.items[0].points).toBe(3);
    const harder = screen({ includePoints: true, difficulty: 'harder' });
    harder.press('새 문항 직접 저작');
    expect(harder.state.case.reflect.items[0].points).toBe(4);
  });

  it('prints [n점] on the item card only for an item that has a 배점, whatever the option says', () => {
    const one = (item: ReconstructedItem, reflect: Partial<ReflectState> = {}) => screen({ items: [item], selectedItemId: item.id, ...reflect }).html;
    expect(one(stored())).toContain('3x-1=8'); // the item is on the screen
    expect(one(stored())).not.toMatch(PRINTED); // no default [3점]
    expect(one(stored({ difficulty: 'harder' }))).not.toMatch(PRINTED); // nor [4점] for the harder kind
    expect(one(stored(), { includePoints: true })).not.toMatch(PRINTED); // the option is for new items only
    expect(one(stored({ points: 4 }))).toContain('[4점]'); // an item made before, with its own 배점, keeps it
    expect(one(stored({ points: 2 }), { includePoints: false })).toContain('[2점]');
    expect(screen().html).not.toMatch(PRINTED); // nothing else on the screen prints one
  });

  it('lets the editor add or remove one item’s 배점: 없음 · 2점 · 3점 · 4점, on the item’s own value', () => {
    const select = (item: ReconstructedItem) => {
      const html = renderToStaticMarkup(createElement(VariantAuthorEditor, { item, onChange: () => undefined, onDone: () => undefined, onDelete: () => undefined }));
      const found = new RegExp(`<select id="author-points-${item.id}"[^>]*>(.*?)</select>`, 's').exec(html);
      expect(found).not.toBeNull();
      return [...found![1].matchAll(/<option value="([^"]*)"( selected="")?>([^<]*)<\/option>/g)].map((m) => [m[1], m[3], Boolean(m[2])]);
    };
    expect(select(stored())).toEqual([['', '없음', true], ['2', '2점', false], ['3', '3점', false], ['4', '4점', false]]);
    expect(select(stored({ difficulty: 'harder' })).find((o) => o[2])).toEqual(['', '없음', true]); // no default for the kind
    expect(select(stored({ points: 4 })).find((o) => o[2])).toEqual(['4', '4점', true]);
    expect(select(stored({ points: 2 })).find((o) => o[2])).toEqual(['2', '2점', true]);
  });
});

describe('배점: what the student gets (receipt paper, whitelist, ATIMATH)', () => {
  const PRINTED = /\[[234]점\]/;
  const snapshot = (item: Record<string, unknown> = {}): ReceiptSnapshot => ({
    serialNo: 'R-1', stage: 'reflect', issuedAt: '2026-12-11', studentLabel: '7번', unitLabel: '중2 일차방정식', title: '질문 영수증', badgeText: 'S · 메타인지 성찰', badgeColor: '#1d56b8',
    reconstructedItem: { title: 't', difficultyLabel: '동형 문제', prompt: '$3x-1=8$일 때, $x$의 값은?', ...item },
    totalCount: 1, totalLabel: '문항',
  });

  it('puts an item on a new receipt with its own 배점 or none, and nothing a student must not see', () => {
    const variant = (over: Partial<ReconstructedItem> = {}): ReconstructedItem => ({
      id: 'v1', title: '넓이', conceptTag: 'c', difficulty: 'harder', responseKind: 'multiple-choice', originalProblem: '원본',
      prompt: '그림과 같이 삼각형 OAB의 넓이는?', choices: [1, 2, 3, 4, 5].map((n) => ({ id: String(n), text: String(n * 3) })),
      answer: { choiceId: '4', canonical: '12', acceptable: ['12.0'] }, hint: '밑변과 높이', explanation: '해설', analysis: { strategy: '전략', commonMistake: '실수' },
      solutionSteps: ['1단계'], figure: FIG, figurePresentation: { labelOffsets: {}, annotations: [], lockedLabels: [], hiddenLabels: [] }, figureText: '',
      box: { kind: 'conditions', items: ['A는 x축 위의 점'] }, ...over,
    });
    const none = receiptItemFromVariant(variant());
    expect(none).toEqual({
      title: '넓이', difficultyLabel: '심화 응용 문제', originalProblem: '원본', prompt: '그림과 같이 삼각형 OAB의 넓이는?',
      choices: [1, 2, 3, 4, 5].map((n) => ({ id: String(n), text: String(n * 3) })), hint: '밑변과 높이', figure: FIG,
      figurePresentation: { labelOffsets: {}, annotations: [], lockedLabels: [], hiddenLabels: [] }, figureText: '', box: { kind: 'conditions', items: ['A는 x축 위의 점'] },
    });
    expect('points' in none).toBe(false); // the harder kind too: no default
    expect(JSON.stringify(none)).not.toMatch(/해설|전략|실수|1단계|12\.0|choiceId/);
    expect([2, 3, 4].map((points) => receiptItemFromVariant(variant({ points: points as 2 | 3 | 4 })).points)).toEqual([2, 3, 4]);
    expect('points' in receiptItemFromVariant(variant({ points: 5 as unknown as 4 }))).toBe(false);
    expect(receiptItemFromVariant(variant({ responseKind: 'math-input', figure: null, box: null })).choices).toBeUndefined();
    // What the teacher sees in the issuing window is what the Worker keeps for the student.
    const kept = pickStudentSafeSnapshot({ ...snapshot(), reconstructedItem: receiptItemFromVariant(variant({ points: 4 })) } as unknown as Record<string, unknown>)?.reconstructedItem;
    expect(kept).toMatchObject({ prompt: '그림과 같이 삼각형 OAB의 넓이는?', points: 4, box: { kind: 'conditions', items: ['A는 x축 위의 점'] } });
  });

  it('prints [n점] in an exam item only when it is given one', () => {
    const html = (points?: 2 | 3 | 4 | null) => renderToStaticMarkup(createElement(ExamItem, { stem: '값은?', number: 1, points }));
    expect(html()).not.toMatch(PRINTED);
    expect(html(null)).not.toMatch(PRINTED);
    expect(html(3)).toContain('<span class="exam-points"> [3점]</span>');
  });

  it('prints it on the receipt paper (issuing window, print, the student’s page) only when the receipt has it', () => {
    const paper = (item?: Record<string, unknown>) => renderToStaticMarkup(createElement(ReceiptPaperContent, { snapshot: snapshot(item) }));
    expect(paper()).toContain('동형 문제');
    expect(paper()).not.toMatch(PRINTED);
    expect(paper({ points: 4 })).toContain('[4점]'); // a receipt issued before, with points in it, still shows them
  });

  it('keeps a stored 배점 through the receipt whitelist and adds none', () => {
    const item = (snap: ReceiptSnapshot) => pickStudentSafeSnapshot(snap as unknown as Record<string, unknown>)?.reconstructedItem;
    const none = item(snapshot());
    expect(none?.prompt).toBe('$3x-1=8$일 때, $x$의 값은?');
    expect(none && 'points' in none).toBe(false);
    expect([2, 3, 4].map((points) => item(snapshot({ points }))?.points)).toEqual([2, 3, 4]);
    for (const odd of [0, 5, '3', null]) expect(item(snapshot({ points: odd })) && 'points' in item(snapshot({ points: odd }))!).toBe(false);
  });

  it('sends ATIMATH the same slide with or without a 배점', () => {
    const slide = (item: Record<string, unknown>) =>
      buildAtiSlides([{ id: '1', createdAt: '2026-12-11T00:00:00Z', snapshot: snapshot(item) as unknown as Record<string, unknown>, answerKey: null, notes: { reconstructed: 'variant:1111111111111111' } } as AtiSourceReceipt]).slides;
    const without = slide({});
    expect(without).toHaveLength(1);
    expect(without[0].blocks[0]).toEqual({ kind: 'text', content: '$3x-1=8$일 때, $x$의 값은?' });
    expect(slide({ points: 4 })).toEqual(without);
    expect(JSON.stringify(without)).not.toMatch(/점\]|points/);
  });
});
