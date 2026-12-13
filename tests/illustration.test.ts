import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  illustrationApiPath,
  sanitizeIllustration,
  sanitizeIllustrationPlan,
  sanitizePublicIllustration,
  sniffImageDimensions,
} from '../src/lib/illustration/types.ts';
import {
  buildIllustrationGenerationPrompt,
  buildIllustrationReviewPrompt,
  detachFigureReference,
  EXPLICIT_ILLUSTRATION_REQUEST_RE,
  guardIllustrationPlanAgainstAnswerLeak,
  ILLUSTRATION_REVIEW_SYSTEM,
  ILLUSTRATION_TOPIC_CUES,
} from '../src/lib/illustration/style.ts';
import { STYLE_REF_G3A11I_BASE64, STYLE_REF_G3A11I_MIME } from '../src/lib/illustration/styleRefAsset.ts';
import { ReceiptTokenProvider } from '../src/lib/illustration/ReceiptTokenContext.tsx';
import { ExamItem } from '../src/components/exam/ExamItem.tsx';
import { ExamSheet } from '../src/components/sheet/ExamSheet.tsx';
import { sheetItemFromSnapshot, sheetItemFromVariant, sheetItemHash } from '../src/lib/sheet/item.ts';
import { sheetVersionForItem, type SheetItem, type SheetLayout, type SheetNote } from '../src/lib/sheet/types.ts';
import {
  layoutFitsItemForVersion,
  sanitizeSheetNoteAny,
  sheetHeightForVersion,
  sheetIllustrationBox,
  sheetPartsForVersion,
} from '../src/lib/sheet/v2.ts';
import { pickStudentSafeSnapshot } from '../worker/routes/receipts.ts';
import { servePublicReceiptIllustration } from '../worker/routes/illustrations.ts';
import { handleLocalWorkerRoute } from '../worker/routes/localWorker.ts';
import { tryLocalWorkerPipeline } from '../worker/ai/localQueue.ts';
import { buildAtiSlides } from '../worker/ati/slides.ts';
import type { WorkerEnv } from '../worker/env.ts';

const VALID_UUID = '11111111-2222-4333-8444-555555555555';
const OTHER_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

/** Minimal valid 128x96 PNG header (magic + IHDR) for pure binary dimension sniffing tests. */
function fakePngBytes(width = 900, height = 600): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13, false); // IHDR length
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // "IHDR"
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

function makeEnv(overrides: Partial<WorkerEnv> = {}): WorkerEnv {
  return {
    ASSETS: { fetch: async () => new Response('ok') } as unknown as Fetcher,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('illustration contracts & style reference asset', () => {
  it('bundles a valid PNG style reference (g3A_11i) with valid dimensions', () => {
    expect(STYLE_REF_G3A11I_MIME).toBe('image/png');
    const raw = Uint8Array.from(atob(STYLE_REF_G3A11I_BASE64), (c) => c.charCodeAt(0));
    const info = sniffImageDimensions(raw);
    expect(info).toEqual({ mimeType: 'image/png', ext: 'png', width: 600, height: 400 });
  });

  it('sanitizes illustrations and strips teacher-only prompt/source for public snapshots', () => {
    const teacherObj = sanitizeIllustration({
      id: VALID_UUID,
      alt: '교실에서 학생 두 명이 제비를 뽑는 장면',
      width: 900,
      height: 600,
      mimeType: 'image/webp',
      prompt: 'Two Korean middle-school students drawing paper lots from an open box.',
      source: 'local-gpt-image-2',
      dataUrl: 'data:image/png;base64,AAAA', // stripped whenever id is a stored UUID
    });
    expect(teacherObj).toEqual({
      id: VALID_UUID,
      alt: '교실에서 학생 두 명이 제비를 뽑는 장면',
      width: 900,
      height: 600,
      mimeType: 'image/webp',
      prompt: 'Two Korean middle-school students drawing paper lots from an open box.',
      source: 'local-gpt-image-2',
    });

    const pub = sanitizePublicIllustration(teacherObj);
    expect(pub).toEqual({
      id: VALID_UUID,
      alt: '교실에서 학생 두 명이 제비를 뽑는 장면',
      width: 900,
      height: 600,
      mimeType: 'image/webp',
    });
    expect(pub).not.toHaveProperty('prompt');
    expect(pub).not.toHaveProperty('source');
  });

  it('builds pedagogical context-aid & spoiler-free generation and Vision QA review prompts', () => {
    const blank = buildIllustrationGenerationPrompt('A student setting a drawn ball aside next to an opaque cloth bag.', {
      comprehensionGoal: '비복원 추출(꺼낸 공을 다시 넣지 않음)과 주머니 안 미지 개수를 이해시킨다.',
      mustShow: ['Student placing one drawn ball beside the bag', 'Opaque drawstring bag'],
      mustHide: ['Unknown number of balls remaining inside the bag', 'Final probability value'],
    });
    expect(blank).toContain('math-problem-context-illustration');
    expect(blank).toContain('STYLE REFERENCE ONLY');
    expect(blank).toContain('#FFFFFF');
    expect(blank).toContain('STRICTLY NO letters, NO Korean (Hangul)');
    expect(blank).toContain('Comprehension goal');
    expect(blank).toContain('Condition anchors that MUST be clearly visible');
    expect(blank).toContain('SPOILER-FREE CONCEALMENT');
    expect(blank).toContain('Opaque drawstring bag');
    expect(blank).toContain('Unknown number of balls remaining inside the bag');

    const withDigits = buildIllustrationGenerationPrompt('Five blank square cards laid in a row.', {
      allowedText: 'card digits 1, 2, 3, 4, 5',
      issues: ['Remove shading inside cards'],
    });
    expect(withDigits).toContain('STRICTLY NO Korean (Hangul)');
    expect(withDigits).toContain('card digits 1, 2, 3, 4, 5');
    expect(withDigits).toContain('Remove shading inside cards');
    expect(withDigits).toContain('Spoiler-free guard:');

    expect(ILLUSTRATION_REVIEW_SYSTEM).toContain('정답·미지수 직간접 스포일러');
    expect(ILLUSTRATION_REVIEW_SYSTEM).toContain('단순 장식·맥락 이해 기여 부족');
    const review = buildIllustrationReviewPrompt({
      stem: '호수 둘레를 두 학생이 같은 지점에서 반대 방향으로 동시에 출발한다.',
      scene: 'Two Korean students at a lake path start point facing opposite directions.',
      comprehensionGoal: '같은 지점에서 반대 방향으로 출발하는 상대 이동 구조를 파악한다.',
      mustShow: ['Two students facing opposite directions at one start point'],
      mustHide: ['Exact meeting point or distance ratio'],
      answerCanonical: '12',
    });
    expect(review).toContain('[이해 목표');
    expect(review).toContain('[반드시 보여줄 조건 앵커 (mustShow)]');
    expect(review).toContain('[절대 드러내지 말아야 할 미지수·결과 스포일러 (mustHide)]');
  });

  it('triggers topic cues broadly across math contexts while excluding pure decorative word problems', () => {
    const matchesCue = (s: string) => ILLUSTRATION_TOPIC_CUES.some((re) => re.test(s));
    expect(matchesCue('두 학생이 호수 둘레를 같은 지점에서 반대 방향으로 출발한다.')).toBe(true);
    expect(matchesCue('한쪽 벽면을 이용하여 직사각형 모양의 울타리를 치려고 한다.')).toBe(true);
    expect(matchesCue('길이가 10cm인 테이프를 2cm씩 겹쳐 이어 붙일 때 전체 길이는?')).toBe(true);
    expect(matchesCue('두 수도관 A, B로 빈 수조에 물을 채우려고 한다.')).toBe(true);
    expect(matchesCue('주머니에서 공을 한 개 꺼내고 다시 넣지 않을 때 확률은?')).toBe(true);
    expect(matchesCue('문구점에서 연필 3자루와 공책 2권을 샀더니 4500원이었다.')).toBe(false);
    expect(matchesCue('현재 형의 나이는 동생의 나이의 2배이다.')).toBe(false);
  });

  it('deterministically strips unstated standalone answer leaks from illustrationPlan allowedText and alt', () => {
    const leaked = {
      needed: true,
      required: false,
      comprehensionGoal: '불투명 주머니에서 공을 꺼내는 상황 이해',
      mustShow: ['불투명 주머니와 꺼내는 손'],
      mustHide: ['주머니 속 흰 공 개수'],
      scene: 'A student reaching into an opaque drawstring bag.',
      allowedText: '7',
      alt: '흰 공 7개가 들어 있는 주머니',
    };
    const guarded = guardIllustrationPlanAgainstAnswerLeak(
      leaked,
      '주머니에 흰 공 $x$개와 검은 공 $3$개가 들어 있다. $x$의 값은?',
      '$7$',
    );
    expect(guarded.allowedText).toBeUndefined();
    expect(guarded.alt).toBe('문제 상황을 나타낸 흑백 선화 삽화');
    expect(guarded.mustHide?.some((h) => h.includes('7'))).toBe(true);

    // Stated stem number (3) is NOT treated as an unstated leak
    const safe = guardIllustrationPlanAgainstAnswerLeak(
      { ...leaked, allowedText: '3', alt: '검은 공 3개와 불투명 주머니' },
      '주머니에 흰 공 $x$개와 검은 공 $3$개가 들어 있다.',
      '$3$',
    );
    expect(safe.allowedText).toBe('3');
    expect(safe.alt).toBe('검은 공 3개와 불투명 주머니');
  });

  it('detaches leading figure references cleanly for text-complete fallback', () => {
    expect(detachFigureReference('그림과 같이 주머니에 흰 공 3개와 검은 공 2개가 들어 있다.')).toBe(
      '주머니에 흰 공 3개와 검은 공 2개가 들어 있다.',
    );
    expect(detachFigureReference('다음 그림과 같이 동전 한 개를 던질 때, 앞면이 나올 확률은?')).toBe(
      '동전 한 개를 던질 때, 앞면이 나올 확률은?',
    );
    expect(detachFigureReference('그림과 같이 원의 넓이는 그림의 색칠한 부분의 2배이다.')).toBeNull();
    expect(EXPLICIT_ILLUSTRATION_REQUEST_RE.test('수능 스타일 일러스트 넣어 주세요')).toBe(true);
  });

  it('validates illustrationPlan (including pedagogical goal/mustShow/mustHide) and sniffs PNG header dimensions', () => {
    expect(sanitizeIllustrationPlan({ needed: false, scene: 'ignored' })).toBeNull();
    expect(
      sanitizeIllustrationPlan({
        needed: true,
        required: false,
        comprehensionGoal: '두 학생이 같은 지점에서 반대 방향으로 출발하는 상황을 이해한다.',
        mustShow: ['출발 지점에 선 두 학생', '반대 방향으로 몸을 돌린 자세', '출발 지점에 선 두 학생'],
        mustHide: '최종 만남 지점과 거리 비율',
        scene: 'Two Korean students at a park track starting line facing opposite directions.',
        allowedText: '',
        alt: '트랙 출발선에서 반대 방향을 향해 선 두 학생',
      }),
    ).toEqual({
      needed: true,
      required: false,
      comprehensionGoal: '두 학생이 같은 지점에서 반대 방향으로 출발하는 상황을 이해한다.',
      mustShow: ['출발 지점에 선 두 학생', '반대 방향으로 몸을 돌린 자세'],
      mustHide: ['최종 만남 지점과 거리 비율'],
      scene: 'Two Korean students at a park track starting line facing opposite directions.',
      alt: '트랙 출발선에서 반대 방향을 향해 선 두 학생',
    });
    expect(sniffImageDimensions(fakePngBytes(1536, 1024))).toEqual({
      mimeType: 'image/png',
      ext: 'png',
      width: 1536,
      height: 1024,
    });
  });
});

describe('Sheet v2 with illustrations (while v1 stays frozen)', () => {
  const pubIllus = { id: VALID_UUID, alt: '주머니 속 흰 공 3개와 검은 공 2개', width: 900, height: 600, mimeType: 'image/webp' as const };
  const plainItem: SheetItem = { heading: '기본 동형 · 재구성 문항', stem: '주머니에 흰 공 3개와 검은 공 2개가 있다.' };
  const illusItem: SheetItem = { ...plainItem, illustration: pubIllus };

  it('routes non-illustration items to v1 and illustration items to v2 without changing v1 hashes', () => {
    expect(sheetVersionForItem(plainItem)).toBe(1);
    expect(sheetVersionForItem(illusItem)).toBe(2);
    expect(sheetItemHash(illusItem)).not.toBe(sheetItemHash(plainItem));
    expect(sheetIllustrationBox(pubIllus)).toEqual({ w: 620, h: 413 });
  });

  it('validates v2 SheetNote layout, height, parts and rejects tampered illus box or unknown v3', () => {
    const illusBox = sheetIllustrationBox(pubIllus);
    const baseLayout: SheetLayout = { h: 0, runs: [[[0, 420, 60]]], illus: illusBox };
    const h = sheetHeightForVersion(illusItem, baseLayout, 2);
    const layout: SheetLayout = { ...baseLayout, h };
    expect(layoutFitsItemForVersion(illusItem, layout, 2)).toBe(true);
    expect(layoutFitsItemForVersion(illusItem, { ...layout, illus: { w: 100, h: 100 } }, 2)).toBe(false);

    const parts = sheetPartsForVersion(illusItem, layout, 2);
    const illusPart = parts.find((p) => p.part === 'illustration');
    expect(illusPart).toBeDefined();
    expect(illusPart?.w).toBe(620);
    expect(illusPart?.h).toBe(413);

    const note: SheetNote = { v: 2, hash: sheetItemHash(illusItem), item: illusItem, layout };
    const clean = sanitizeSheetNoteAny(note);
    expect(clean?.v).toBe(2);
    expect(clean?.item.illustration).toEqual(pubIllus);
    // Unknown future versions preserve their version marker so clients prompt the user to refresh.
    expect(sanitizeSheetNoteAny({ ...note, v: 3 })?.v).toBe(3);

    const html = renderToStaticMarkup(
      createElement(ReceiptTokenProvider, { token: 'ABC234' }, createElement(ExamSheet, { sheet: clean! })),
    );
    expect(html).toContain('class="xs1 xs2"');
    expect(html).toContain('data-sheet-part="illustration"');
    expect(html).toContain(`/api/public/receipts/ABC234/illustrations/${VALID_UUID}`);
  });

  it('copies student-safe illustration into SheetItem and ExamItem under ReceiptTokenProvider', () => {
    const fromVariant = sheetItemFromVariant(
      {
        prompt: '그림과 같이 공을 뽑는다.',
        box: null,
        figure: null,
        illustration: { ...pubIllus, prompt: 'secret teacher prompt', source: 'local-gpt-image-2' },
        figureText: '대체 텍스트',
        choices: [],
        responseKind: 'math-input',
      },
      { heading: '재구성 문항' },
    );
    expect(fromVariant?.illustration).toEqual(pubIllus);
    expect(fromVariant?.figureText).toBeUndefined();

    const snap = pickStudentSafeSnapshot({
      stage: 'reflect',
      title: '확률',
      reconstructedItem: {
        title: '공 뽑기',
        difficultyLabel: '기본',
        prompt: '그림과 같이 공을 뽑는다.',
        illustration: { ...pubIllus, prompt: 'should be stripped', source: 'vertex-gemini-image' },
      },
    });
    expect(snap?.reconstructedItem?.illustration).toEqual(pubIllus);
    expect(snap?.reconstructedItem?.illustration).not.toHaveProperty('prompt');

    const fromSnap = sheetItemFromSnapshot(snap, 'reconstructed');
    expect(fromSnap?.illustration).toEqual(pubIllus);

    const examHtml = renderToStaticMarkup(
      createElement(
        ReceiptTokenProvider,
        { token: 'XYZ987' },
        createElement(ExamItem, { stem: '공 뽑기', illustration: pubIllus }),
      ),
    );
    expect(examHtml).toContain('class="exam-illustration"');
    expect(examHtml).toContain(`/api/public/receipts/XYZ987/illustrations/${VALID_UUID}`);
    expect(illustrationApiPath(pubIllus, { receiptToken: 'XYZ987' })).toBe(`/api/public/receipts/XYZ987/illustrations/${VALID_UUID}`);
  });
});

describe('Security & routing: public receipt illustrations, local worker auth, 15s fallback, ATIMATH fallback', () => {
  it('blocks unreferenced illustration UUIDs on public receipt route (404)', async () => {
    const env = makeEnv({ SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'svc-key' });
    const snapshot = {
      reconstructedItem: { illustration: { id: VALID_UUID, alt: 'a', width: 900, height: 600 } },
    };
    const res = await servePublicReceiptIllustration(env, snapshot, OTHER_UUID);
    expect(res.status).toBe(404);
  });

  it('enforces local worker secret configuration (404 off, 401 bad key)', async () => {
    const req = new Request('https://re.atimath.app/api/local-worker/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Baeum-Local-Worker-Key': 'wrong-key' },
      body: JSON.stringify({ workerId: 'macmini-1' }),
    });
    const offRes = await handleLocalWorkerRoute(req, makeEnv(), '/heartbeat');
    expect(offRes.status).toBe(404);

    const badRes = await handleLocalWorkerRoute(
      req,
      makeEnv({ BAEUM_LOCAL_WORKER_SECRET: 'a'.repeat(48), SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'svc' }),
      '/heartbeat',
    );
    expect(badRes.status).toBe(401);
  });

  it('falls back immediately to cloud when local worker is unconfigured, offline, or personalKeyFirst', async () => {
    const disabled = await tryLocalWorkerPipeline(makeEnv(), {
      teacherId: VALID_UUID,
      kind: 'reconstruct',
      payload: {},
      personalKeyFirst: false,
    });
    expect(disabled).toEqual({ usedLocal: false, reason: 'disabled' });

    const byok = await tryLocalWorkerPipeline(
      makeEnv({ BAEUM_LOCAL_WORKER_SECRET: 's'.repeat(40), SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'svc' }),
      { teacherId: VALID_UUID, kind: 'reconstruct', payload: {}, personalKeyFirst: true },
    );
    expect(byok).toEqual({ usedLocal: false, reason: 'disabled' });
  });

  it('falls back to safe text block in ATIMATH slides when an item has only an illustration', () => {
    const plan = buildAtiSlides([
      {
        id: 'r1',
        createdAt: '2026-12-13T00:00:00Z',
        snapshot: {
          reconstructedItem: {
            title: '주머니 공 뽑기',
            prompt: '그림과 같이 흰 공 3개와 검은 공 2개가 있다.',
            figure: null,
            illustration: { id: VALID_UUID, alt: '흰 공 3개와 검은 공 2개가 담긴 주머니', width: 900, height: 600 },
          },
        },
        answerKey: null,
        notes: {},
      },
    ]);
    expect(plan.slides).toHaveLength(1);
    expect(plan.slides[0].blocks).toContainEqual({
      kind: 'text',
      content: '[그림: 흰 공 3개와 검은 공 2개가 담긴 주머니]',
    });
  });
});
