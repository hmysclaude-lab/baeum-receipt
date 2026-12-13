import { gateFigure } from '../../src/lib/figure/gate.ts';
import type { LiveItemKey, ReceiptAnswerKey } from '../../src/lib/live/protocol.ts';
import { ATI_CHOICE_ID_RE, ATI_LIMITS, ATI_NOTE_KEY_RE, atiText } from './config.ts';
import type { AtiSlide, AtiSlideBlock } from './client.ts';

/**
 * Receipt problems → ATIMATH slides (docs/integration/ATI-BAEUM-LINK-v1.md §4-2). One slide per note: the core
 * problem once for a case, each reconstructed problem once. Answers, explanations and grading never leave.
 */

/** What the builder needs from one receipt of the link (the student-safe snapshot plus the note mapping). */
export interface AtiSourceReceipt {
  id: string;
  createdAt: string;
  snapshot: Record<string, unknown>;
  /** Only its `responseKind` is used, to pick the kind of answer box. The key itself is never sent. */
  answerKey: ReceiptAnswerKey | null;
  /** Slot → note key in the room (`buildRoomMeta(row).notes`); empty when the receipt has its own pads. */
  notes: Partial<Record<LiveItemKey, string>>;
}

/** Every text that leaves goes through `atiText` (no control characters, no broken pairs, length capped). */
const clip = atiText;
const CIRCLED = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'];

function responseBlocks(item: Record<string, unknown>, key: ReceiptAnswerKey | null): AtiSlideBlock[] {
  const kind = key?.reconstructed?.responseKind;
  const choices = Array.isArray(item.choices)
    ? item.choices
        .map((c) => ({ id: clip((c as { id?: unknown })?.id, 64), text: clip((c as { text?: unknown })?.text, 300) }))
        .filter((c) => c.text)
    : [];
  const wantsChoices = choices.length > 0 && (kind === undefined || kind === 'multiple-choice');
  if (wantsChoices) {
    const ids = new Set(choices.map((c) => c.id));
    const fits =
      choices.length >= ATI_LIMITS.choicesMin &&
      choices.length <= ATI_LIMITS.choicesMax &&
      ids.size === choices.length &&
      choices.every((c) => ATI_CHOICE_ID_RE.test(c.id));
    if (fits) return [{ kind: 'choices', choices }];
    // ATIMATH cannot take these choices as buttons: show them in the text and ask for the answer in words.
    const listed = choices.map((c, i) => `${CIRCLED[i] ?? `(${i + 1})`} ${c.text}`).join('\n');
    return [{ kind: 'text', content: atiText(listed, ATI_LIMITS.text) }, { kind: 'answer', format: 'text', prompt: '답' }];
  }
  const format = kind === 'math-input' ? 'math' : kind === 'essay' ? 'essay' : 'text';
  return [{ kind: 'answer', format, prompt: format === 'essay' ? '풀이와 답' : '답' }];
}

/** A figure goes out only in the form both apps parse (our gate), and one bad figure never blocks the link. */
function figureBlock(raw: unknown, alt: string): AtiSlideBlock | null {
  const gated = raw && typeof raw === 'object' ? gateFigure(raw) : null;
  return gated?.ok ? { kind: 'figure', spec: gated.spec, alt } : null;
}

/** (가)(나) conditions or <보기> ㄱ·ㄴ·ㄷ as the lines an exam paper prints (ATIMATH has no box block). */
function boxText(raw: unknown): string {
  const box = raw && typeof raw === 'object' ? (raw as { kind?: unknown; items?: unknown }) : null;
  const items = Array.isArray(box?.items) ? box.items.map((x) => clip(x, 500)).filter(Boolean).slice(0, 5) : [];
  if (!items.length) return '';
  const statements = box?.kind === 'statements';
  const marks = statements ? ['ㄱ.', 'ㄴ.', 'ㄷ.', 'ㄹ.', 'ㅁ.'] : ['(가)', '(나)', '(다)', '(라)', '(마)'];
  return atiText([...(statements ? ['<보기>'] : []), ...items.map((t, i) => `${marks[i]} ${t}`)].join('\n'), ATI_LIMITS.text);
}

/** Extracts student-safe alt text from an illustration object when present. */
function illustrationAlt(raw: unknown): string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return '';
  return clip((raw as { alt?: unknown }).alt, 300);
}

function problemSlide(noteKey: string, snapshot: Record<string, unknown>): AtiSlide | null {
  const text = clip(snapshot.problemText, ATI_LIMITS.text);
  if (!text) return null;
  const blocks: AtiSlideBlock[] = [{ kind: 'text', content: text }];
  const figure = figureBlock(snapshot.problemFigure, '문제 그림');
  if (figure) blocks.push(figure);
  else {
    const alt = illustrationAlt(snapshot.problemIllustration);
    const words = clip(snapshot.problemFigureText, 1_000);
    if (alt) blocks.push({ kind: 'text', content: atiText(`[그림: ${alt}]`, ATI_LIMITS.text) });
    else if (words) blocks.push({ kind: 'text', content: words });
  }
  blocks.push({ kind: 'answer', format: 'text', prompt: '답' });
  return { noteKey, title: '핵심 문제', blocks };
}

function reconstructedSlide(noteKey: string, snapshot: Record<string, unknown>, key: ReceiptAnswerKey | null): AtiSlide | null {
  const item = (snapshot.reconstructedItem ?? null) as Record<string, unknown> | null;
  const prompt = clip(item?.prompt, ATI_LIMITS.text);
  if (!item || !prompt) return null;
  const blocks: AtiSlideBlock[] = [{ kind: 'text', content: prompt }];
  const box = boxText(item.box);
  if (box) blocks.push({ kind: 'text', content: box });
  // ATIMATH parses the figure with the same spec file and refuses the whole request on an unknown key, so only a
  // figure that passes our own gate goes out, in its canonical form. One bad figure must not block the link.
  const figure = figureBlock(item.figure, '문제 그림');
  if (figure) {
    blocks.push(figure);
  } else {
    const alt = illustrationAlt(item.illustration);
    const figureText = clip(item.figureText, 1_000);
    if (alt) blocks.push({ kind: 'text', content: atiText(`[그림: ${alt}]`, ATI_LIMITS.text) });
    else if (figureText) blocks.push({ kind: 'text', content: figureText });
  }
  blocks.push(...responseBlocks(item, key));
  const hint = clip(item.hint, ATI_LIMITS.hint);
  return { noteKey, title: clip(item.title, ATI_LIMITS.title) || '재구성 문항', blocks, ...(hint ? { hint } : {}) };
}

export interface AtiSlidePlan {
  /** In sending order: the core problem first, then reconstructed problems in the order they were issued. */
  slides: AtiSlide[];
  /** Note keys left out because the link already has 20 slides. Their receipts get no ati button. */
  omitted: string[];
}

/**
 * Slides for a link from its receipts. A note that appears on several receipts is built from the first one
 * issued (ATIMATH never changes a slide it already has). `existing` lists note keys ATIMATH already holds, so
 * they keep their place when the limit is reached.
 */
export function buildAtiSlides(receipts: readonly AtiSourceReceipt[], existing: readonly string[] = []): AtiSlidePlan {
  const ordered = [...receipts].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const byNote = new Map<string, AtiSlide>();
  for (const r of ordered) {
    for (const slot of ['problem', 'reconstructed'] as const) {
      const noteKey = r.notes[slot] ?? slot;
      if (byNote.has(noteKey) || !ATI_NOTE_KEY_RE.test(noteKey)) continue;
      const slide = slot === 'problem' ? problemSlide(noteKey, r.snapshot) : reconstructedSlide(noteKey, r.snapshot, r.answerKey);
      if (slide) byNote.set(noteKey, slide);
    }
  }
  const rank = (s: AtiSlide) => (existing.includes(s.noteKey) ? 0 : 1);
  const all = [...byNote.values()].sort((a, b) => rank(a) - rank(b) || Number(b.noteKey === 'problem') - Number(a.noteKey === 'problem'));
  return { slides: all.slice(0, ATI_LIMITS.slides), omitted: all.slice(ATI_LIMITS.slides).map((s) => s.noteKey) };
}
