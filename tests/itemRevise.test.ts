import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleAiRoute } from '../worker/routes/ai.ts';
import { callReviseItemAi, ApiHttpError } from '../src/lib/api.ts';
import * as supabaseMod from '../src/lib/supabase.ts';
import { gateAiFigure } from '../src/lib/figure/normalize.ts';
import { terseFigure } from '../src/lib/figure/promptRules.ts';
import type { FigureSpec } from '../src/lib/figure/spec.ts';
import type { ReconstructedItem } from '../src/types/domain.ts';
import type { WorkerEnv } from '../worker/env.ts';

/**
 * Leaf 1.3 (D): 「문항 수정하기」. POST /api/ai/revise-item revises the whole item the way the teacher asked, with the
 * same sign-in, limits, personal-key rules and metering as 「AI 동형문항 만들기」, and checks the answer exactly like a
 * new item (the shared `checkExamItem`), keeping the item's kind and 배점. `callReviseItemAi` reads it like a new
 * item, asks again for a figure that failed (at most twice), and never passes an old figure with old numbers off as
 * the new one.
 *
 * Helpers at the top (`mockApp`, `stored`, `ringFigure`, `ringStem`) are for every test in this file, the dialog's too.
 */

afterEach(() => vi.restoreAllMocks());

const env = {
  ASSETS: {} as Fetcher,
  SUPABASE_URL: 'https://test.supabase.co',
  SUPABASE_ANON_KEY: 'anon',
  SUPABASE_SERVICE_ROLE_KEY: 'service',
  ANTHROPIC_API_KEY: 'sk-ant-test-ok',
} as WorkerEnv;

type Upstream = { prompts: string[]; calls: string[]; reserved: Array<Record<string, unknown>> };

/**
 * What the Worker calls, as `teacher`: sign-in (refused when `signedIn` is false), the AI slot (`slot`: an id, or
 * null when the shared pool is used up), the model (one answer per call, in order) and the ledger.
 */
function upstream(answers: unknown[], teacher: string, options: { signedIn?: boolean; slot?: string | null } = {}) {
  const seen: Upstream = { prompts: [], calls: [], reserved: [] };
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    seen.calls.push(url);
    if (url.includes('/auth/v1/user')) {
      if (options.signedIn === false) return Response.json({ msg: 'invalid JWT' }, { status: 401 });
      return Response.json({ id: teacher, email: 't@school.kr', email_confirmed_at: '2026-12-09T00:00:00Z', app_metadata: { role: 'teacher' } });
    }
    if (url.includes('/rest/v1/rpc/reserve_ai_slot')) {
      seen.reserved.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
      return Response.json(options.slot === undefined ? '22222222-3333-4444-8555-666666666666' : options.slot);
    }
    if (url.includes('api.anthropic.com')) {
      const body = JSON.parse(String(init?.body || '{}')) as { messages?: Array<{ content: Array<{ type: string; text?: string }> }> };
      seen.prompts.push((body.messages ?? []).flatMap((m) => m.content.filter((c) => c.type === 'text').map((c) => c.text ?? '')).join('\n'));
      const answer = answers.shift() ?? {};
      return Response.json({ model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(answer) }], usage: { input_tokens: 10, output_tokens: 10 } });
    }
    if (url.includes('/rest/v1/ai_usage_ledger')) return new Response(null, { status: 204 });
    return new Response('[]', { status: 200 });
  };
  return { seen, fetcher };
}

/** Each test signs in as a teacher of its own (and from an address of its own): the route allows 30 calls a minute. */
let teacher = '';
function mockAi(answers: unknown[], options: { signedIn?: boolean; slot?: string | null } = {}) {
  teacher = crypto.randomUUID();
  const { seen, fetcher } = upstream(answers, teacher, options);
  vi.spyOn(globalThis, 'fetch').mockImplementation(fetcher);
  return seen;
}
const revise = (body: unknown, path = '/revise-item') =>
  handleAiRoute(
    new Request(`https://example.com/api/ai${path}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt', 'Content-Type': 'application/json', 'CF-Connecting-IP': teacher },
      body: JSON.stringify(body),
    }),
    env,
    path,
    () => undefined,
  );
const revised = async (body: unknown) => {
  const res = await revise(body);
  expect(res.status).toBe(200);
  return ((await res.json()) as { result: { item: Record<string, any> } }).result.item;
};

/** The browser's side too: `/api/ai/*` goes to the real route, so a test runs client → Worker → model and back. */
function mockApp(answers: unknown[]) {
  teacher = crypto.randomUUID();
  const { seen, fetcher } = upstream(answers, teacher);
  const bodies: Array<Record<string, any>> = [];
  const paths: string[] = [];
  vi.spyOn(supabaseMod, 'getAccessToken').mockResolvedValue('jwt');
  vi.spyOn(supabaseMod, 'getSupabase').mockReturnValue(null);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (!url.startsWith('/api/ai/')) return fetcher(input, init);
    bodies.push(JSON.parse(String(init?.body)) as Record<string, any>);
    paths.push(url.slice('/api/ai'.length));
    const headers = new Headers(init?.headers);
    headers.set('CF-Connecting-IP', teacher);
    return handleAiRoute(new Request(`https://example.com${url}`, { method: 'POST', headers, body: String(init?.body) }), env, url.slice('/api/ai'.length), () => undefined);
  });
  return { ...seen, bodies, paths };
}

/** The user's screenshot: a ring (big circle minus a small one), radius r and the small circle's diameter r. */
const ringStem = (r: number, tail = '큰 원에서 작은 원을 제외한 색칠한 부분의 넓이는? (단, 원주율은 3.14이다.)') =>
  `그림과 같이 반지름이 ${r} cm인 큰 원 안에 지름이 ${r} cm인 작은 원이 있다. ${tail}`;
const ringFigure = (r: number, caption = `반지름이 ${r} cm인 큰 원 안에 지름이 ${r} cm인 작은 원. 큰 원에서 작은 원을 뺀 부분이 색칠되어 있다`) => ({
  kind: 'geometry',
  caption,
  points: [
    { name: 'O', rule: 'xy', values: [0, 0], mark: 'dot' },
    { name: 'A', rule: 'polar', refs: ['O'], values: [r, 90], label: '' },
    { name: 'B', rule: 'polar', refs: ['O'], values: [r / 2, 0], label: '' },
    { name: 'C', rule: 'polar', refs: ['O'], values: [r / 2, 180], label: '' },
  ],
  items: [
    { type: 'circle', refs: ['O', 'A'], style: 'fill' },
    { type: 'circle', refs: ['O', 'B'], style: 'fill' },
    { type: 'segment', refs: ['O', 'A'] },
    { type: 'segment', refs: ['C', 'B'] },
    { type: 'length', refs: ['O', 'A'], text: `${r} cm` },
    { type: 'length', refs: ['C', 'B'], text: `${r} cm` },
  ],
  checks: [{ type: 'oncircle', refs: ['O', 'A'], values: [r] }],
});
const gated = (raw: unknown): FigureSpec => {
  const g = gateAiFigure(raw);
  if (!g.ok) throw new Error(`fixture refused: ${g.errors.join(' | ')}`);
  return g.spec;
};
const RING8 = gated(ringFigure(8));
const RING6 = gated(ringFigure(6));
const choices = (values: number[]) => values.map((v, i) => ({ id: String(i + 1), text: String(v) }));

/** The item on the card, as the case keeps it (a numbers-only variant with the ring). */
const stored = (over: Partial<ReconstructedItem> = {}): ReconstructedItem => ({
  id: 'item-ring',
  title: '큰 원에서 작은 원 뺀 넓이',
  conceptTag: '원의 넓이',
  difficulty: 'numbers',
  responseKind: 'multiple-choice',
  originalProblem: '원본 문제',
  prompt: ringStem(8),
  choices: choices([100.48, 125.6, 150.72, 175.84, 200.96]),
  answer: { choiceId: '3', canonical: '150.72', acceptable: [] },
  hint: '두 원의 넓이를 각각 구해 봐요.',
  explanation: '64π − 16π = 48π',
  analysis: { strategy: '넓이의 차', commonMistake: '지름을 반지름으로 씀' },
  solutionSteps: ['큰 원의 넓이', '작은 원의 넓이', '차'],
  keptCondition: '두 원의 중심이 같다',
  checkExpr: '3.14*64-3.14*16',
  figureText: '',
  figure: RING8,
  figurePresentation: { labelOffsets: { 'point:O': { dx: 4, dy: 0 } }, annotations: [], lockedLabels: [], hiddenLabels: [] },
  box: null,
  points: 3,
  createdAt: '2026-12-11T00:00:00.000Z',
  ...over,
});
/** What the route is sent for that item (what `callReviseItemAi` sends). */
const requestFor = (item: ReconstructedItem, teacherRequest: string, extra: Record<string, unknown> = {}) => ({
  unitLabel: '중1 원의 넓이',
  teacherRequest,
  item: { ...item, figure: item.figure ?? null },
  ...extra,
});
/** The model's revision: the stored item's fields with `over` on top (the model writes them all). */
const answer = (over: Record<string, unknown> = {}) => {
  const { id: _id, originalProblem: _o, figurePresentation: _p, createdAt: _c, points: _pt, ...fields } = stored();
  return { item: { ...fields, figure: 'keep', ...over } };
};
/** The same item with the radius 6 instead of 8 (stem, choices, answer and the calculation all follow). */
const sixes = { prompt: ringStem(6), choices: choices([56.52, 70.65, 84.78, 98.91, 113.04]), answer: { choiceId: '3', canonical: '84.78', acceptable: [] }, checkExpr: '3.14*36-3.14*9' };

describe('POST /api/ai/revise-item: who may ask, and what must be sent', () => {
  it('refuses a caller who is not a signed-in teacher, before anything reaches the model', async () => {
    const seen = mockAi([answer()], { signedIn: false });
    const res = await revise(requestFor(stored(), '숫자를 더 쉽게'));
    expect(res.status).toBe(401);
    expect(seen.prompts).toHaveLength(0);
  });

  it('wants what to change, in words (control characters and blanks are nothing), and the item with its stem', async () => {
    const seen = mockAi([answer()]);
    for (const teacherRequest of [undefined, '', '   ', '\u0000\u200b\n', 42]) {
      const res = await revise({ ...requestFor(stored(), ''), teacherRequest });
      expect(res.status, String(teacherRequest)).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('어떻게 고칠지 적어 주세요.');
    }
    for (const item of [undefined, null, 'item', [], { ...stored(), prompt: '  ' }]) {
      const res = await revise({ unitLabel: 'u', teacherRequest: '숫자를 더 쉽게', item });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('고칠 문항이 없습니다.');
    }
    expect(seen.prompts).toHaveLength(0);
    expect(seen.reserved).toHaveLength(0); // nothing metered
  });

  it('is metered as `reconstruct`, the existing ledger feature (the ledger has a database check)', async () => {
    const seen = mockAi([answer()]);
    await revised(requestFor(stored(), '문장을 더 간결하게 다듬기'));
    expect(seen.reserved.map((r) => r.p_feature)).toEqual(['reconstruct']);
    expect(seen.calls.some((u) => u.includes('/rest/v1/ai_usage_ledger'))).toBe(true);
  });

  it('shares the per-teacher limit with the other AI routes', async () => {
    mockAi([]);
    for (let i = 0; i < 30; i += 1) expect((await revise({ unitLabel: 'u', teacherRequest: '', item: null }, i % 2 ? '/revise-item' : '/reconstruct')).status).not.toBe(429);
    expect((await revise(requestFor(stored(), '숫자를 더 쉽게'))).status).toBe(429);
  });

  it('follows the personal-key rule: with the shared pool used up and no key of their own, 402 like the others', async () => {
    const seen = mockAi([answer()], { slot: null });
    const res = await revise(requestFor(stored(), '숫자를 더 쉽게'));
    expect(res.status).toBe(402);
    expect(((await res.json()) as { code: string }).code).toBe('PERSONAL_KEY_REQUIRED');
    expect(seen.prompts).toHaveLength(0);
  });
});

describe('POST /api/ai/revise-item: the prompt', () => {
  it('carries the item, its figure, the original problem and the cleaned request in a block of its own', async () => {
    const seen = mockAi([answer()]);
    await revised(requestFor(stored(), `  작은 원은 흰색으로\n비우고 ${'더'.repeat(600)}`, { originalProblem: '반지름이 10인 원 …', originalFigure: ringFigure(10) }));
    const text = seen.prompts[0];
    expect(/<teacher_request>\n(.*)\n<\/teacher_request>/.exec(text)?.[1]).toBe(`작은 원은 흰색으로 비우고 ${'더'.repeat(600)}`.slice(0, 500));
    expect(text).toContain(`[지금 그림 (ati-figure/1)] ${JSON.stringify(terseFigure(RING8))}`);
    expect(text).toContain(`[원본 그림 (ati-figure/1)] ${JSON.stringify(terseFigure(gated(ringFigure(10))))}`);
    expect(text).toContain(JSON.stringify(ringStem(8)).slice(1, -1)); // the stem, inside the item's JSON
    expect(text).toContain('요청한 것만 바꾼다');
    expect(text).toContain('"keep"');
    expect(text).toContain('difficulty는 "numbers" 그대로 쓴다');
    expect(text).toContain('정확히 5개'); // the reconstruct item rules
    expect(text).toContain('배점은 매기지 않는다');
  });
});

describe('POST /api/ai/revise-item: the answer is checked like a new item, keeping the kind and 배점', () => {
  it('keeps the item’s difficulty and 배점 whatever the model writes, and takes a [n점] off the stem', async () => {
    mockAi([answer({ difficulty: 'harder', points: 4, prompt: `${ringStem(8, '색칠한 부분의 넓이를 구하시오.')} [4점]` })]);
    const item = await revised(requestFor(stored(), '문장을 수능 문체로'));
    expect(item.difficulty).toBe('numbers');
    expect(item.points).toBe(3);
    expect(item.prompt).toBe(ringStem(8, '색칠한 부분의 넓이를 구하시오.'));
    mockAi([answer({ points: 4 })]);
    expect('points' in (await revised(requestFor(stored({ points: undefined }), '문장을 더 간결하게')))).toBe(false);
  });

  it('runs the same checks: five choices, the calculation, the box', async () => {
    mockAi([answer({ choices: choices([1, 2, 3, 4]), checkExpr: '3.14*64-3.14*15', box: { kind: 'conditions', items: ['두 원의 중심은 같다', ' '] } })]);
    const item = await revised(requestFor(stored(), '선택지를 더 헷갈리게'));
    expect(item.checkWarning).toMatch(/보기가 4개예요/);
    expect(item.checkWarning).toMatch(/검산/);
    expect(item.box).toEqual({ kind: 'conditions', items: ['두 원의 중심은 같다'] });
  });

  it('keeps the item’s own figure for "keep" (or no figure written) when the stated numbers are the same', async () => {
    for (const figure of ['keep', undefined, null]) {
      mockAi([answer({ prompt: ringStem(8, '색칠한 부분의 넓이를 구하시오.'), figure })]);
      const item = await revised(requestFor(stored(), '문장을 더 간결하게'));
      expect(item.figure, String(figure)).toEqual(RING8);
      expect(item.figureRepair).toBeUndefined();
    }
    // A "(단, …)" note is a convention, not part of the figure: dropping it changes nothing drawn.
    mockAi([answer({ prompt: ringStem(8, '색칠한 부분의 넓이를 구하시오.').replace(' (단, 원주율은 3.14이다.)', '') })]);
    expect((await revised(requestFor(stored(), '원주율 조건은 빼 줘'))).figure).toEqual(RING8);
  });

  it('never keeps the old figure when a stated number changed: "keep", or the same figure copied, is sent back to be redrawn', async () => {
    for (const figure of ['keep', ringFigure(8)]) {
      mockAi([answer({ ...sixes, figure })]);
      const item = await revised(requestFor(stored(), '숫자를 더 쉽게'));
      expect(item.figure).toBeNull();
      expect(item.figureRepair.errors[0]).toMatch(/수치/);
      expect(item.figureRepair.failed).toEqual(figure === 'keep' ? RING8 : figure); // the structure to redraw from
    }
  });

  it('refuses a new figure that still shows a number the item no longer states, and keeps one drawn with the new numbers', async () => {
    mockAi([answer({ ...sixes, figure: ringFigure(8, '반지름이 큰 원과 작은 원. 사이가 색칠되어 있다') })]);
    const stale = await revised(requestFor(stored(), '숫자를 더 쉽게'));
    expect(stale.figure).toBeNull();
    expect(stale.figureRepair.errors[0]).toBe('그림에 고치기 전 수치(8)가 남아 있어요. 고친 문항의 수치로 다시 그려야 해요.');
    mockAi([answer({ ...sixes, figure: ringFigure(6) })]);
    const fresh = await revised(requestFor(stored(), '숫자를 더 쉽게'));
    expect(fresh.figure).toEqual(RING6);
    expect(fresh.figureRepair).toBeUndefined();
  });

  it('refuses a new figure that fails the gate or shows the answer, with the reasons and the figure', async () => {
    const contradiction = { ...ringFigure(6), checks: [{ type: 'oncircle', refs: ['O', 'A'], values: [7] }] };
    mockAi([answer({ ...sixes, figure: contradiction })]);
    const failed = await revised(requestFor(stored(), '숫자를 더 쉽게'));
    expect(failed.figure).toBeNull();
    expect(failed.figureRepair.failed).toEqual(contradiction);
    const showing = { ...ringFigure(6), caption: '색칠한 부분의 넓이는 84.78' };
    mockAi([answer({ ...sixes, figure: showing })]);
    const leak = await revised(requestFor(stored(), '숫자를 더 쉽게'));
    expect(leak.figure).toBeNull();
    expect(leak.figureRepair.errors[0]).toMatch(/정답이 드러나/);
  });

  it('drops the figure when the teacher asks for it to go, and then asks for none (the teacher’s words win)', async () => {
    const stem = '반지름이 8 cm인 원의 넓이에서 반지름이 4 cm인 원의 넓이를 뺀 값은? (단, 원주율은 3.14이다.)';
    for (const [request, figure] of [['그림은 빼고 식으로만 묻게 바꿔 줘', null], ['그림 없이 문장으로만', 'keep'], ['그림 삭제해 주세요', ringFigure(8)]] as const) {
      mockAi([answer({ prompt: stem, figure })]);
      const item = await revised(requestFor(stored(), request));
      expect(item.figure, request).toBeNull();
      expect(item.figureRepair, request).toBeUndefined();
    }
    // …and only then: keeping it, or a hint about solving without it, is not a request to drop it.
    for (const request of ['그림은 빼지 말고 문장만 다듬어 줘', '그림 없이도 풀 수 있게 힌트를 바꿔 줘']) {
      mockAi([answer({ prompt: ringStem(8, '색칠한 부분의 넓이를 구하시오.') })]);
      expect((await revised(requestFor(stored(), request))).figure, request).toEqual(RING8);
    }
  });

  it('copies what the answer leaves out from the item, and says so when there is no revision at all', async () => {
    mockAi([{ item: { prompt: ringStem(8, '색칠한 부분의 넓이를 구하시오.'), figure: 'keep' } }]);
    const item = await revised(requestFor(stored(), '문장을 더 간결하게'));
    expect(item).toMatchObject({ title: stored().title, hint: stored().hint, choices: stored().choices, answer: stored().answer, responseKind: 'multiple-choice' });
    mockAi([{ note: '못 고쳤어요' }]);
    const res = await revise(requestFor(stored(), '문장을 더 간결하게'));
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toMatch(/수정안을 내지 못했어요/);
  });
});

describe('callReviseItemAi', () => {
  it('sends the item and the request as the route reads them, and keeps the item’s id, kind, 배점 and creation time', async () => {
    const { bodies, paths } = mockApp([answer({ prompt: ringStem(8, '색칠한 부분의 넓이를 구하시오.'), difficulty: 'harder', points: 4 })]);
    const { item, figureNote, meta } = await callReviseItemAi({ caseId: 'case-1', unitLabel: '중1 원의 넓이', item: stored(), teacherRequest: '  문장을\n더 간결하게  ', originalProblem: '원본 문제' });
    expect(paths).toEqual(['/revise-item']);
    expect(bodies[0]).toMatchObject({ caseId: 'case-1', unitLabel: '중1 원의 넓이', teacherRequest: '문장을 더 간결하게', originalProblem: '원본 문제' });
    expect(bodies[0].item).toMatchObject({ prompt: ringStem(8), figure: RING8, points: 3, difficulty: 'numbers' });
    expect('id' in bodies[0].item || 'attempt' in bodies[0].item || 'figurePresentation' in bodies[0].item).toBe(false);
    expect(item).toMatchObject({ id: 'item-ring', difficulty: 'numbers', points: 3, createdAt: '2026-12-11T00:00:00.000Z', originalProblem: '원본 문제', prompt: ringStem(8, '색칠한 부분의 넓이를 구하시오.') });
    expect(item.figure).toEqual(RING8);
    expect(item.figurePresentation).toEqual(stored().figurePresentation); // the same figure keeps its label positions
    expect(figureNote).toBeUndefined();
    expect(meta.model).toBe('claude-opus-5-5');
  });

  it('asks for nothing without a request', async () => {
    const { paths } = mockApp([]);
    await expect(callReviseItemAi({ unitLabel: 'u', item: stored(), teacherRequest: ' \n ' })).rejects.toBeInstanceOf(ApiHttpError);
    expect(paths).toHaveLength(0);
  });

  it('asks again for a figure that failed, at most twice, each time with the last figure and reasons', async () => {
    const { bodies, paths } = mockApp([answer({ ...sixes, figure: 'keep' }), { figure: ringFigure(8), note: '' }, { figure: ringFigure(6), note: '' }]);
    const { item, figureNote } = await callReviseItemAi({ unitLabel: 'u', item: stored(), teacherRequest: '숫자를 더 쉽게' });
    expect(paths).toEqual(['/revise-item', '/redraw-figure', '/redraw-figure']);
    expect(bodies.slice(1).map((body) => body.teacherRequest)).toEqual(['숫자를 더 쉽게', '숫자를 더 쉽게']);
    expect(bodies[1]).toMatchObject({ failed: RING8, prompt: ringStem(6) });
    expect(bodies[1].errors[0]).toMatch(/수치/);
    expect(item.figure).toEqual(RING6);
    expect(item.figureRepair).toBeNull();
    expect('figurePresentation' in item).toBe(false); // a new figure: the old label positions do not apply
    expect(figureNote).toBeUndefined();
  });

  it('when the figure still fails and the stated numbers are the same, keeps the item’s own figure and says so', async () => {
    const contradiction = { ...ringFigure(8), checks: [{ type: 'oncircle', refs: ['O', 'A'], values: [7] }] };
    const { paths } = mockApp([answer({ prompt: ringStem(8, '색칠한 부분의 넓이를 구하시오.'), figure: contradiction }), { figure: contradiction, note: '' }, { figure: null, note: '' }]);
    const { item, figureNote } = await callReviseItemAi({ unitLabel: 'u', item: stored(), teacherRequest: '그림을 발문에 맞게 고치기' });
    expect(paths.filter((p) => p === '/redraw-figure')).toHaveLength(2);
    expect(item.figure).toEqual(RING8);
    expect(item.figurePresentation).toEqual(stored().figurePresentation);
    expect(item.figureRepair).toBeNull();
    expect(figureNote).toMatch(/지금 그림을 그대로 두었어요/);
  });

  it('when the numbers changed and no figure passes, the revision has no figure and keeps the repair note: the old one is never shown as new', async () => {
    mockApp([answer({ ...sixes, figure: 'keep' }), { figure: ringFigure(8), note: '' }, { figure: null, note: '그릴 수 없어요.' }]);
    const { item, figureNote } = await callReviseItemAi({ unitLabel: 'u', item: stored(), teacherRequest: '숫자를 더 쉽게' });
    expect(item.figure).toBeNull();
    expect(item.figureRepair?.errors[0]).toBe('그릴 수 없어요.');
    expect(item.figureRepair?.failed).toEqual(RING8); // kept only as what the next redraw starts from, never as the figure
    expect(figureNote).toMatch(/「그림 다시 그리기」/);
  });

  it('does not ask for a figure the revised item does not need', async () => {
    const { paths } = mockApp([answer({ prompt: '$2x+3=7$일 때, $x$의 값은?', responseKind: 'math-input', choices: [], answer: { choiceId: '', canonical: '2', acceptable: [] }, checkExpr: '', figure: null })]);
    const { item, figureNote } = await callReviseItemAi({ unitLabel: 'u', item: stored({ figure: null, figurePresentation: undefined, prompt: '$2x+1=5$일 때, $x$의 값은?' }), teacherRequest: '숫자를 바꿔 줘' });
    expect(paths).toEqual(['/revise-item']);
    expect(item.figure).toBeNull();
    expect(item.figureRepair).toBeNull();
    expect(figureNote).toBeUndefined();
  });
});

/* ------------------------------------------------------------------------------------------------------------------
 * The dialog's side (ItemReviseDialog, and the card in ReflectPanel): what 「바꾸기」 keeps and resets, what counts as
 * work it would drop, what the dialog says changed, and the markup a teacher and a screen reader meet. The flow in a
 * real browser (open, ask, compare, 「닫기」, 「바꾸기」 with the warning, focus) is tests/e2e/local-revise.mjs.
 * ---------------------------------------------------------------------------------------------------------------- */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { cleanTeacherRequest } from '../worker/routes/ai.ts';
import { emptyAttempt } from '../src/lib/variant.ts';
import { createBlankCase } from '../src/lib/offlineHsteps.ts';
import { ReflectPanel } from '../src/components/hsteps/ReflectPanel.tsx';
import {
  applyItemRevision,
  cleanReviseRequest,
  ItemReviseDialog,
  REVISE_RECEIPT_NOTE,
  REVISE_REQUEST_MAX,
  REVISE_SUGGESTIONS,
  REVISE_WORK_WARNING,
  revisedItemFor,
  reviseSuggestions,
  revisionChanges,
  withSuggestion,
  workOnItem,
} from '../src/components/hsteps/ItemReviseDialog.tsx';
import type { CurriculumCoreData, ReflectState, VariantAttemptState } from '../src/types/domain.ts';

/** A practice record with work on it: ② picked and graded, and two pen strokes on the pad. */
const worked = (over: Partial<VariantAttemptState> = {}): VariantAttemptState => ({
  ...emptyAttempt(),
  selectedId: '2',
  checked: true,
  correct: false,
  checkedAt: '2026-12-11T01:00:00.000Z',
  strokes: [
    { id: 's1', tool: 'pen', color: '#111', width: 2, points: [{ x: 10, y: 10 }, { x: 40, y: 12 }] },
    { id: 's2', tool: 'pen', color: '#111', width: 2, points: [{ x: 10, y: 30 }, { x: 40, y: 32 }] },
  ] as unknown as VariantAttemptState['strokes'],
  ...over,
});
/** The model's revision of the ring with radius 6 (as `callReviseItemAi` returns it: a draft with a fresh record). */
const revisionSix = (over: Partial<ReconstructedItem> = {}): ReconstructedItem => ({
  ...stored({ ...sixes, figure: RING6, figurePresentation: undefined, explanation: '36π − 9π = 27π' }),
  attempt: undefined,
  ...over,
});

describe('「바꾸기」: what the revision keeps from the item, and what starts again', () => {
  it('keeps the id, the kind (difficulty), 배점, the original problem and the creation time; the practice record starts empty', () => {
    const current = stored({ attempt: worked(), __sample: true, needsRecheck: true });
    const out = revisedItemFor(current, revisionSix({ id: 'another', difficulty: 'harder', points: 4, originalProblem: '다른 원본', createdAt: '2027-01-01T00:00:00.000Z', __sample: true, needsRecheck: true, attempt: worked() }));
    expect(out).toMatchObject({ id: 'item-ring', difficulty: 'numbers', points: 3, originalProblem: '원본 문제', createdAt: '2026-12-11T00:00:00.000Z' });
    expect(out.prompt).toBe(ringStem(6));
    expect(out.figure).toEqual(RING6);
    expect(out.answer).toEqual(sixes.answer);
    expect(out.attempt).toEqual(emptyAttempt());
    expect('__sample' in out || 'needsRecheck' in out).toBe(false); // a revised sample is the teacher's own; AI's revision is checked like a new item
  });

  it('keeps label positions only for the very same figure, and no 배점 on an item that had none', () => {
    const labels = stored().figurePresentation;
    expect(revisedItemFor(stored(), revisionSix()).figurePresentation).toBeUndefined(); // a new figure: old positions do not apply
    expect(revisedItemFor(stored(), revisionSix({ ...stored(), figurePresentation: { stray: true } })).figurePresentation).toEqual(labels);
    expect(revisedItemFor(stored({ figure: null, figurePresentation: labels }), revisionSix({ figure: null })).figurePresentation).toBeUndefined();
    const noPoints = revisedItemFor(stored({ points: undefined }), revisionSix({ points: 4 }));
    expect('points' in noPoints).toBe(false);
    // An item made before creation times were kept takes the revision's.
    expect(revisedItemFor(stored({ createdAt: undefined }), revisionSix({ createdAt: '2026-12-11T09:00:00.000Z' })).createdAt).toBe('2026-12-11T09:00:00.000Z');
  });

  it('puts the revision in the same place of the list and leaves everything else as it was', () => {
    const first = stored({ id: 'item-a', prompt: '첫째' });
    const third = stored({ id: 'item-c', prompt: '셋째', attempt: worked() });
    const reflect: ReflectState = { ...createBlankCase().reflect, items: [first, stored({ attempt: worked() }), third], selectedItemId: 'item-ring', includePoints: true };
    const next = applyItemRevision(reflect, 'item-ring', revisionSix());
    expect(next.items.map((it) => it.id)).toEqual(['item-a', 'item-ring', 'item-c']);
    expect(next.items[0]).toBe(first);
    expect(next.items[2]).toBe(third); // another item's work is not touched
    expect(next.items[1].prompt).toBe(ringStem(6));
    expect(next.items[1].attempt).toEqual(emptyAttempt());
    const { items: _a, ...restBefore } = reflect;
    const { items: _b, ...restAfter } = next;
    expect(restAfter).toEqual(restBefore);
    expect(reflect.items[1].prompt).toBe(ringStem(8)); // the state given is not mutated
    // An item that is gone (deleted meanwhile) changes nothing.
    expect(applyItemRevision(reflect, 'item-gone', revisionSix())).toBe(reflect);
  });

  it('counts as work that would be lost: an answer picked, typed or graded, and ink on the practice pad', () => {
    expect(workOnItem(stored({ attempt: undefined }))).toEqual({ answered: false, ink: false });
    expect(workOnItem(stored({ attempt: emptyAttempt() }))).toEqual({ answered: false, ink: false });
    expect(workOnItem(stored({ attempt: { ...emptyAttempt(), value: '   ' } }))).toEqual({ answered: false, ink: false });
    expect(workOnItem(stored({ attempt: { ...emptyAttempt(), value: '84.78' } })).answered).toBe(true);
    expect(workOnItem(stored({ attempt: { ...emptyAttempt(), selectedId: '3' } })).answered).toBe(true);
    expect(workOnItem(stored({ attempt: { ...emptyAttempt(), selfVerdict: 'wrong', checked: true } })).answered).toBe(true);
    expect(workOnItem(stored({ attempt: worked({ selectedId: '', checked: false, correct: null }) }))).toEqual({ answered: false, ink: true });
    expect(workOnItem(stored({ attempt: worked() }))).toEqual({ answered: true, ink: true });
    // Pages of a pad without ink are not work (the sheet is frozen with the first stroke).
    expect(workOnItem(stored({ attempt: { ...emptyAttempt(), pages: 3 } as VariantAttemptState }))).toEqual({ answered: false, ink: false });
  });
});

describe('「문항 수정하기」: what the dialog says, and the request', () => {
  it('names what changed in the order an item is read, and nothing for spacing alone', () => {
    expect(revisionChanges(stored(), revisionSix())).toEqual(['발문', '그림', '선택지', '정답', '해설']);
    expect(revisionChanges(stored(), stored())).toEqual([]);
    expect(revisionChanges(stored(), stored({ prompt: `  ${ringStem(8).replace(/ /g, '  ')}\n`, attempt: worked() }))).toEqual([]);
    expect(revisionChanges(stored(), stored({ hint: '큰 원과 작은 원의 넓이를 따로 구해요.' }))).toEqual(['힌트']);
    expect(revisionChanges(stored(), stored({ box: { kind: 'conditions', items: ['두 원의 중심은 같다'] } }))).toEqual(['조건·보기 상자']);
    expect(revisionChanges(stored(), stored({ box: { kind: 'conditions', items: [] } }))).toEqual([]); // an empty box is no box
    expect(revisionChanges(stored(), stored({ solutionSteps: ['큰 원', '작은 원', '빼기'] }))).toEqual(['해설']);
    expect(revisionChanges(stored({ figure: null, figureText: '큰 원 안의 작은 원' }), stored({ figure: null, figureText: '작은 원은 비어 있다' }))).toEqual(['그림']);
    const math = revisionChanges(stored(), stored({ responseKind: 'math-input', choices: [], answer: { choiceId: '', canonical: '150.72', acceptable: [] } }));
    expect(math).toEqual(['문항 형식', '선택지', '정답']);
  });

  it('cleans the request exactly as the server does (so an empty one never leaves the browser)', () => {
    for (const raw of ['', '   ', '\u0000​\n', '  작은 원은\n흰색으로  ', `반지름을 6으로 ${'더'.repeat(600)}`, 'a b­c', '😀'.repeat(260), 42 as unknown as string, undefined as unknown as string]) {
      expect(cleanReviseRequest(raw), JSON.stringify(raw)).toBe(cleanTeacherRequest(raw, 500));
    }
    expect(REVISE_REQUEST_MAX).toBe(500);
  });

  it('offers a few one-press requests that fit the item, and writes them into the field without repeating or overflowing', () => {
    expect(REVISE_SUGGESTIONS).toEqual(['문장을 더 간결하게 다듬기', '그림을 발문에 맞게 고치기', '그림을 실생활 상황에 맞게 다시 그리기', '숫자를 더 쉽게', '선택지를 더 헷갈리게']);
    expect(reviseSuggestions(stored())).toEqual([...REVISE_SUGGESTIONS]);
    expect(reviseSuggestions(stored({ figure: null, responseKind: 'math-input' }))).toEqual(['문장을 더 간결하게 다듬기', '숫자를 더 쉽게']);
    expect(reviseSuggestions(stored({ figure: null, figureRepair: { errors: ['x'] } }))).toEqual(expect.arrayContaining(['그림을 발문에 맞게 고치기', '그림을 실생활 상황에 맞게 다시 그리기']));
    expect(reviseSuggestions(stored({ figure: null, figureText: '원 모양 꽃밭 둘레에 폭 2 m인 길' }))).toContain('그림을 실생활 상황에 맞게 다시 그리기');
    expect(withSuggestion('', '숫자를 더 쉽게')).toBe('숫자를 더 쉽게');
    expect(withSuggestion('  ', '숫자를 더 쉽게')).toBe('숫자를 더 쉽게');
    expect(withSuggestion('반지름은 6으로,', '숫자를 더 쉽게')).toBe('반지름은 6으로, 숫자를 더 쉽게');
    expect(withSuggestion('숫자를 더 쉽게', '숫자를 더 쉽게')).toBe('숫자를 더 쉽게');
    const full = '가'.repeat(495);
    expect(withSuggestion(full, '숫자를 더 쉽게')).toBe(full);
  });
});

describe('「문항 수정하기」 on the screen (server-rendered markup)', () => {
  const UNIT = { id: 'unit-m1-circle', schoolLevel: 'middle', gradeCode: 'm1', gradeLabel: '중1', shortGrade: '중1', semester: '2', name: '원의 넓이', aliases: [], standardIds: [], prereqUnitIds: [], rootQuestion: '' };
  const CORE = {
    version: 't', counts: { courses: 0, standards: 0, contentElements: 0, units: 1, standardLinks: 0, typesTotal: 0, verifiedLinksTotal: 0 },
    courses: [], standards: [], contentElements: [], units: [UNIT], standardLinks: [], bank: {},
  } as unknown as CurriculumCoreData;
  const noop = () => undefined;

  it('puts the button in the item card’s head, after the mode switch (the top right), and mounts no dialog until it is pressed', () => {
    const blank = createBlankCase(UNIT.id);
    const html = renderToStaticMarkup(
      createElement(ReflectPanel, {
        core: CORE, studentCase: { ...blank, reflect: { ...blank.reflect, items: [stored()], selectedItemId: 'item-ring' } }, fallbackPhoto: null,
        onSelectUnit: noop, onOpenUnitPicker: noop, onUpdateCase: noop, onIssueReceipt: () => false, onPersonalKeyRequired: noop, onToast: noop,
      }),
    );
    const head = html.slice(html.indexOf('variant-card-head'), html.indexOf('</div></div>', html.indexOf('data-item-revise-open')));
    expect(head).toContain('variant-card-head--revise');
    expect(head.indexOf('variant-card-meta')).toBeLessThan(head.indexOf('variant-mode-switch'));
    expect(head.indexOf('variant-mode-switch')).toBeLessThan(head.indexOf('data-item-revise-open'));
    expect(head).toContain('문항 수정하기');
    expect(html.match(/문항 수정하기/g)).toHaveLength(1);
    expect(html).not.toContain('수정안 만들기');
    expect(html).not.toContain('data-item-revise-dialog');
  });

  it('opens with a required request field (label, hint, limit), the one-press requests, the item as it is, and 「바꾸기」 held until there is a revision', () => {
    const html = renderToStaticMarkup(
      createElement(ItemReviseDialog, {
        isOpen: true, onOpenChange: noop, item: stored(), studentCase: createBlankCase(UNIT.id), number: 1, caseId: 'case-1', unitLabel: '중1 원의 넓이',
        original: { text: '원본 문제', figure: null, figureText: '' }, onReplace: noop, onEditByHand: noop, onPersonalKeyRequired: noop,
      }),
    );
    const field = /<textarea([^>]*)>/.exec(html)?.[1] ?? '';
    expect(field).toMatch(/required=""/);
    expect(field).toMatch(/aria-required="true"/);
    expect(field).toMatch(/maxLength="500"|maxlength="500"/);
    const id = /id="([^"]+)"/.exec(field)?.[1];
    expect(html).toContain(`for="${id}"`);
    const hint = /aria-describedby="([^"]+)"/.exec(field)?.[1];
    expect(html).toContain(`id="${hint}"`);
    expect(html).toContain('어떻게 고칠까요?');
    for (const s of REVISE_SUGGESTIONS) expect(html).toContain(s);
    expect(html).toContain('수정안 만들기');
    expect(html).toMatch(/<button[^>]*aria-disabled="true"[^>]*>(?:(?!<\/button>).)*바꾸기/);
    expect(html).toContain('닫기');
    expect(html).toContain('직접 고치기');
    expect(html).toContain(REVISE_RECEIPT_NOTE);
    expect(html).toContain('data-revise-side="current"');
    expect(html).not.toContain('data-revise-side="revision"');
    expect(html).toContain(ringStem(8).slice(0, 12)); // the item being revised is shown
    expect(REVISE_WORK_WARNING).toBe('이 문항의 풀이 기록과 연습장 필기는 지워져요.');
  });
});

describe('「수정안 만들기」 → 「바꾸기」, client → Worker → model and back', () => {
  it('replaces the ring with the radius-6 revision: same id and place, new stem, figure and answer, and the old work gone', async () => {
    mockApp([answer({ ...sixes, explanation: '36π − 9π = 27π', figure: ringFigure(6) })]);
    const current = stored({ attempt: worked() });
    const { item: revision, figureNote } = await callReviseItemAi({ caseId: 'case-1', unitLabel: '중1 원의 넓이', item: current, teacherRequest: '숫자를 더 쉽게' });
    expect(figureNote).toBeUndefined();
    expect(revisionChanges(current, revision)).toEqual(['발문', '그림', '선택지', '정답', '해설']);
    expect(workOnItem(current)).toEqual({ answered: true, ink: true }); // so the dialog asks first
    const other = stored({ id: 'item-other', prompt: '다른 문항', attempt: worked() });
    const before: ReflectState = { ...createBlankCase().reflect, items: [other, current], selectedItemId: 'item-ring' };
    const after = applyItemRevision(before, current.id, revision);
    expect(after.items[1]).toMatchObject({ id: 'item-ring', difficulty: 'numbers', points: 3, prompt: ringStem(6), answer: sixes.answer, createdAt: current.createdAt });
    expect(after.items[1].figure).toEqual(RING6);
    expect(after.items[1].attempt).toEqual(emptyAttempt());
    expect(after.items[0]).toBe(other);
    expect(after.selectedItemId).toBe('item-ring');
  });
});
