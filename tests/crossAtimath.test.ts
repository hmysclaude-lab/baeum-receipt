/**
 * Cross-check with ATIMATH's real code (ATI-BAEUM-LINK-v1).
 *
 * Each app tests the link against its own stand-in for the other, so both suites can be green while the two do
 * not actually meet. This file runs ATIMATH's own contract module next to ours: what one side sends is fed to
 * the other side's real parser. It found three real mismatches before the link was switched on (2026-12-10).
 *
 * It needs a checkout of the ATIMATH repository, so it is skipped unless ATIMATH_REPO points at one:
 *
 *   ATIMATH_REPO="/path/to/ati-math" npx vitest run tests/crossAtimath.test.ts
 *
 * Run it whenever either side changes its link code (ours: worker/ati/*; theirs: src/mini/baeum/contract.ts).
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { LiveStroke } from '../src/lib/live/protocol.ts';
import { PROMPT_FIGURE_EXEMPLAR } from '../worker/ai/prompts.ts';
import { parseExStroke, parseExStrokes, toExStroke as brToEx } from '../worker/ati/inkMerge.ts';
import { signAtiRequest, sha256Hex } from '../worker/ati/signature.ts';
import { buildAtiSlides, type AtiSourceReceipt } from '../worker/ati/slides.ts';

type Author = 'student' | 'teacher';
type Ex = { id: string; width: number; fontSize?: number; color: string };

/** The part of ATIMATH's `src/mini/baeum/contract.ts` this file uses. */
interface AtimathContract {
  toExStroke(stroke: unknown, author: Author): Ex | null;
  fromExStroke(ex: unknown): { stroke: unknown; author: Author } | null;
  sameExStroke(a: unknown, b: unknown): boolean;
  exchangeableNote(strokes: unknown[], teacherStrokes: unknown[]): { tooLarge: boolean; strokes: unknown[] };
  parseBaeumLink(input: unknown): { slides: Array<{ noteKey: string }> };
  baeumScreen(slide: unknown, newId: () => string): { components: unknown[] };
  baeumSignatureBase(timestamp: string, direction: string, target: string, bodyHash: string): string;
  parseBaeumEntryHash(hash: string): unknown;
  baeumReceiptUrl(origin: string, code: string): string;
}

const repo = process.env.ATIMATH_REPO?.trim();
const contractPath = repo ? join(repo, 'src/mini/baeum/contract.ts') : '';
if (repo && !existsSync(contractPath)) {
  throw new Error(`ATIMATH_REPO is set, but ${contractPath} does not exist.`);
}

let am: AtimathContract;

describe.skipIf(!repo)('ATIMATH cross-check (set ATIMATH_REPO to run)', () => {
  beforeAll(async () => {
    // Vite does not load a file from outside this project when its path is only known at run time (its file
    // access check), so the module and what it imports are bundled here and loaded from memory.
    const { build } = await import('esbuild');
    const bundle = await build({ entryPoints: [contractPath], bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent' });
    const source = Buffer.from(bundle.outputFiles[0].text).toString('base64');
    am = (await import(/* @vite-ignore */ `data:text/javascript;base64,${source}`)) as AtimathContract;
  });

  // ATIMATH pads work in fractions of the page width; ours in 1000 × 600 units per page.
  const amStroke = (id: string, tool: string, width: number, color: string, pts: Array<[number, number]>, extra: Record<string, unknown> = {}) => ({
    id,
    tool,
    color,
    width,
    points: pts.map(([x, y]) => ({ x, y, t: 0 })),
    ...extra,
  });

  describe('ATIMATH ink → 배움잇다: what ATIMATH sends must be something we accept', () => {
    const cases: Array<[string, unknown]> = [
      ['pen 1px', amStroke('pen-aaaaaaa-bbbbbbb', 'pen', 1, '#111827', [[0.1, 0.1], [0.5, 0.5]])],
      ['pen 2px', amStroke('pen-aaaaaaa-ccccccc', 'pen', 2, '#111827', [[0.1234, 0.9], [0.5, 1.7]])],
      ['pen 9px', amStroke('pen-aaaaaaa-ddddddd', 'pen', 9, '#DC2626', [[0, 0], [1, 9]])],
      ['highlighter 18px', amStroke('hl-1', 'highlighter', 18, '#fde047', [[0.2, 0.2], [0.8, 0.2]])],
      ['rectangle', amStroke('rect-1', 'rectangle', 3, '#2563eb', [[0.2, 0.2], [0.4, 0.4]])],
      ['arrow', amStroke('arrow-1', 'arrow', 3, 'rgb(37, 99, 235)', [[0.2, 0.2], [0.4, 0.4]])],
      ['rgba colour', amStroke('pen-rgba', 'pen', 3, 'rgba(37, 99, 235, 0.5)', [[0.2, 0.2], [0.4, 0.4]])],
      ['percent rgb colour', amStroke('pen-pct', 'pen', 3, 'rgb(10%, 20%, 30%)', [[0.2, 0.2], [0.4, 0.4]])],
      ['decimal rgb colour', amStroke('pen-dec', 'pen', 3, 'rgba(10.5, 20, 30, 50%)', [[0.2, 0.2], [0.4, 0.4]])],
      ['4-digit hex', amStroke('pen-h4', 'pen', 3, '#abcd', [[0.2, 0.2], [0.4, 0.4]])],
      ['text default size', amStroke('text-1', 'text', 2, '#111827', [[0.1, 0.1], [0.3, 0.16]], { text: 'x=3', fontSize: 0.045 })],
      ['text odd size', amStroke('text-2', 'text', 2, '#111827', [[0.1, 0.1], [0.3, 0.16]], { text: '답 😀', fontSize: 0.0437 })],
    ];
    // Colours we keep in our own spelling: ATIMATH adopts that spelling once, then both sides agree.
    const respelled = new Set(['percent rgb colour', 'decimal rgb colour']);

    for (const [name, stroke] of cases) {
      it(name, () => {
        const sent = am.toExStroke(stroke, 'student');
        expect(sent, 'ATIMATH decided not to send this stroke').not.toBeNull();
        const accepted = parseExStroke(sent);
        expect(accepted, `we refuse what ATIMATH sends: ${JSON.stringify(sent)}`).not.toBeNull();
        // What we store and answer at the next `open` must look unchanged to ATIMATH (no rewrite at every reopen).
        const back = { ...accepted!, author: 'student' as const };
        if (respelled.has(name)) {
          expect(am.sameExStroke(sent, back)).toBe(false);
          const adopted = am.fromExStroke(back);
          expect(adopted).not.toBeNull();
          const again = am.toExStroke(adopted!.stroke, 'student');
          expect(am.sameExStroke(again, back), 'the two sides must settle after one round').toBe(true);
          expect(parseExStroke(again)?.color).toBe(back.color);
          return;
        }
        expect({
          sent: { width: sent!.width, fontSize: sent!.fontSize, color: sent!.color },
          stored: { width: back.width, fontSize: back.fontSize, color: back.color },
          sameForAtimath: am.sameExStroke(sent, back),
        }).toMatchObject({ sameForAtimath: true });
      });
    }

    it('a whole note in one push (one stroke we refuse would fail all of it)', () => {
      const note = am.exchangeableNote(cases.map(([, s]) => s), []);
      expect(note.tooLarge).toBe(false);
      expect(parseExStrokes(note.strokes)).not.toBeNull();
    });
  });

  describe('배움잇다 ink → ATIMATH: what we answer at open must be something ATIMATH can hold', () => {
    const live = (s: Partial<LiveStroke> & { id: string }): LiveStroke =>
      ({ tool: 'pen', color: '#111111', width: 3, points: [{ x: 10, y: 10 }, { x: 990.5, y: 5399.9 }], author: 'student', t0: 1796900000000, t1: 1796900001000, ...s }) as LiveStroke;
    const cases: Array<[string, LiveStroke]> = [
      ['pen', live({ id: 'st_m1x2y3_ab12cd' })],
      ['thin pen after a resize', live({ id: 'st_m1x2y3_thin', width: 0.5 })],
      ['teacher highlighter', live({ id: 'st_m1x2y3_hl', tool: 'highlighter', width: 18, color: '#fde047', author: 'teacher' })],
      ['legacy highlighter', live({ id: 'st_m1x2y3_old', tool: 'highlighter', width: 4, color: '#fde047' })],
      ['rectangle', live({ id: 'st_m1x2y3_rect', tool: 'rect', points: [{ x: 100, y: 100 }, { x: 300, y: 260 }] })],
      ['text', live({ id: 'st_m1x2y3_text', tool: 'text', points: [{ x: 100, y: 100 }, { x: 200, y: 135 }], text: '답: 3', fontSize: 27 })],
      ['text with an emoji', live({ id: 'st_m1x2y3_emo', tool: 'text', points: [{ x: 100, y: 100 }, { x: 200, y: 135 }], text: '잘했어요 👍', fontSize: 27 })],
      ['rgba colour', live({ id: 'st_m1x2y3_rgba', color: 'rgba(17, 17, 17, 0.5)' })],
    ];
    for (const [name, stroke] of cases) {
      it(name, () => {
        const sent = brToEx(stroke);
        const held = am.fromExStroke(sent);
        expect(held, `ATIMATH cannot hold what we answer: ${JSON.stringify(sent)}`).not.toBeNull();
        // Round trip: when ATIMATH sends it back we must see the same stroke (no phantom edit).
        const accepted = parseExStroke(am.toExStroke(held!.stroke, held!.author));
        expect(accepted).not.toBeNull();
        expect({ id: accepted!.id, tool: accepted!.tool, width: accepted!.width, fontSize: accepted!.fontSize, points: accepted!.points, author: accepted!.author }).toEqual({
          id: stroke.id,
          tool: stroke.tool,
          width: stroke.width,
          fontSize: stroke.fontSize,
          points: stroke.points,
          author: stroke.author,
        });
      });
    }
  });

  describe('배움잇다 slides → ATIMATH: what we send must pass ATIMATH’s own parser', () => {
    const src = (id: string, snapshot: Record<string, unknown>, notes: Record<string, string>, answerKey: unknown = null): AtiSourceReceipt =>
      ({ id, createdAt: `2026-12-10T0${id}:00:00Z`, snapshot, answerKey, notes }) as AtiSourceReceipt;
    const link = (slides: unknown, over: Record<string, unknown> = {}) => ({
      id: '0b6f5f0e-6d1c-4c59-9d0a-3d7d6f0e9a11',
      title: '일차방정식의 활용',
      student: { alias: '7번', number: '' },
      studentToken: '0123456789abcdef'.repeat(4),
      expiresAt: '2027-01-09T09:00:00.000Z',
      slides,
      ...over,
    });

    it('core problem, multiple choice with a figure, math input, essay', () => {
      const { slides } = buildAtiSlides([
        src('1', { problemText: '방정식 $2x+3=11$ 을 풀어라.\n(단, $x$는 자연수)' }, { problem: 'problem' }),
        src(
          '2',
          { reconstructedItem: { title: '재구성 1', prompt: '비를 구하시오.', choices: [{ id: 'c1', text: '$1:2$' }, { id: 'c2', text: '$1:3$' }], hint: '비를 세워 보세요.', figure: PROMPT_FIGURE_EXEMPLAR } },
          { reconstructed: 'variant:9f2c61d0a4b7e835' },
        ),
        src('3', { reconstructedItem: { prompt: '값을 구하시오.', figureText: '삼각형 ABC' } }, { reconstructed: 'variant:1111111111111111' }, { reconstructed: { responseKind: 'math-input', canonical: 'x' } }),
        src('4', { reconstructedItem: { prompt: '설명하시오.' } }, { reconstructed: 'variant:2222222222222222' }, { reconstructed: { responseKind: 'essay', canonical: '' } }),
      ]);
      const parsed = am.parseBaeumLink(link(slides));
      expect(parsed.slides.map((s) => s.noteKey)).toEqual(slides.map((s) => s.noteKey));
      // And ATIMATH can turn every slide into a screen.
      let n = 0;
      for (const slide of parsed.slides) expect(am.baeumScreen(slide, () => `id-${(n += 1)}`).components.length).toBeGreaterThan(0);
    });

    it('text with an emoji or mathematical letters, and an alias with an emoji', () => {
      const { slides } = buildAtiSlides([src('1', { problemText: '😀 다음을 구하시오: 𝑥 + 2 = 5' }, { problem: 'problem' })]);
      expect(() => am.parseBaeumLink(link(slides)), 'problem text with an emoji / 𝑥').not.toThrow();
      expect(() => am.parseBaeumLink(link(slides, { student: { alias: '🐰 토끼', number: '' } })), 'alias with an emoji').not.toThrow();
    });

    it('text with a stray control character', () => {
      const { slides } = buildAtiSlides([src('1', { problemText: '다음을\u0007 구하시오' }, { problem: 'problem' })]);
      expect(() => am.parseBaeumLink(link(slides)), 'control character in the problem text').not.toThrow();
    });
  });

  describe('signature and student address', () => {
    it('both sides build the same text to sign', async () => {
      const body = '{"action":"baeumLinkStatus","teacher":{"mode":"google","email":"teacher@example.com"}}';
      const hash = await sha256Hex(body);
      expect(am.baeumSignatureBase('1796900000', 'baeum>atimath', 'POST baeumLinkStatus', hash)).toBe(['v1', '1796900000', 'baeum>atimath', 'POST baeumLinkStatus', hash].join('\n'));
      const headers = await signAtiRequest('test-secret-do-not-use-0123456789abcdef', { direction: 'baeum>atimath', target: 'POST baeumLinkStatus', body, timestamp: 1796900000 });
      expect(headers['X-Ati-Link-Signature']).toBe('v1=4942525dd4eb766bfe6ea6b3ef87b5bb9c21c48b8e5cdbcb7719e8ddd4e24fa6');
    });

    it('ATIMATH reads the address we build', () => {
      const frag = new URLSearchParams({ t: '0123456789abcdef'.repeat(4), s: '5f6a7b8c-1111-4222-8333-444455556666', c: 'K7M4P9' }).toString();
      expect(am.parseBaeumEntryHash(`#${frag}`)).toEqual({ token: '0123456789abcdef'.repeat(4), screenId: '5f6a7b8c-1111-4222-8333-444455556666', receiptCode: 'K7M4P9' });
      expect(am.baeumReceiptUrl('https://re.atimath.app', 'K7M4P9')).toBe('https://re.atimath.app/K7M4P9');
    });
  });
});
