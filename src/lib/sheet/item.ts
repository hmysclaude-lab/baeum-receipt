/**
 * What is printed on a sheet: `SheetItem`s built from a receipt snapshot (student pad, teacher live view) or
 * from the item being practised (R practice pad), and the hash that says two of them print the same.
 *
 * Whitelist by construction: every constructor copies named fields only. None of them reads `answer`, `hint`,
 * `explanation`, `solutionSteps`, `analysis`, or a choice's `correct` flag or note, so nothing a student
 * receives through a sheet can carry them. An item without 배점 gets none.
 *
 * Pure (no DOM, no React): the Worker builds the room's own copy of the item with the same functions.
 */
import type { ExamBox, ExamPoints, PublicItemIllustration, ReceiptSnapshot, ReconstructedItem } from '../../types/domain.ts';
import type { LiveItemKey } from '../live/protocol.ts';
import type { SheetItem } from './types.ts';

const CORE_HEADING = '핵심 문제';
const VARIANT_HEADING = '재구성 문항';

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const trimmed = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/* ─────────────────────────────────────────────────── choices written inside a photo-read stem ── */

const CHOICE_MARKS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'] as const;

/**
 * A problem read from a photo keeps its ①~⑤ inside the text; the sheet prints them as choices under the
 * figure. This is the rule of `splitStemChoices` in src/components/exam/ExamItem.tsx as it was when the sheet
 * was released, copied here on purpose: what it decides is stored in the note, so a later edit of the ordinary
 * exam item cannot change what a new sheet of an old problem prints. Strict: at least four marks in order
 * starting at ①, nothing but choices after ①, each choice one short line, and ① not inside `$…$`. Anything
 * else comes back whole.
 */
function splitInlineChoices(text: string): { stem: string; choices: Array<{ id: string; text: string }> } {
  const whole = { stem: text, choices: [] as Array<{ id: string; text: string }> };
  const first = text.indexOf(CHOICE_MARKS[0]);
  if (first <= 0) return whole;
  const stem = text.slice(0, first).trimEnd();
  if (!stem.trim()) return whole;
  if ((stem.match(/(?<!\\)\$/g) ?? []).length % 2 === 1) return whole;
  const choices: Array<{ id: string; text: string }> = [];
  let rest = text.slice(first);
  for (let i = 0; i < CHOICE_MARKS.length; i += 1) {
    const next = i + 1 < CHOICE_MARKS.length ? rest.indexOf(CHOICE_MARKS[i + 1]) : -1;
    const body = (next === -1 ? rest.slice(1) : rest.slice(1, next)).trim();
    if (!body || body.length > 80 || body.includes('\n') || CHOICE_MARKS.some((mark) => body.includes(mark))) return whole;
    choices.push({ id: String(i + 1), text: body });
    if (next === -1) break;
    rest = rest.slice(next);
  }
  return choices.length >= 4 ? { stem, choices } : whole;
}

/* ──────────────────────────────────────────────────────────────────────────── building ── */

/** The printed fields as the callers hand them over; `build` keeps what can be printed and nothing else. */
interface PrintedFields {
  heading: string;
  number?: unknown;
  stem: unknown;
  points?: unknown;
  box?: unknown;
  figure?: unknown;
  figurePresentation?: unknown;
  illustration?: unknown;
  figureText?: unknown;
  choices?: unknown;
}

const ILLUS_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ILLUS_INLINE_RE = /^inline-[a-z0-9_-]{4,48}$/i;
const ILLUS_DATA_URL_RE = /^data:image\/(?:png|webp|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;
const ILLUS_MIMES: ReadonlySet<string> = new Set(['image/png', 'image/webp', 'image/jpeg']);

/** Reads a student-safe illustration field-by-field (no enumeration, no prompt/source kept). */
function readIllustration(value: unknown): PublicItemIllustration | undefined {
  if (!isRecord(value)) return undefined;
  const id = typeof value.id === 'string' ? value.id.trim() : '';
  const rawData = typeof value.dataUrl === 'string' ? value.dataUrl.trim() : '';
  const dataUrl = rawData && rawData.length <= 550_000 && ILLUS_DATA_URL_RE.test(rawData) ? rawData : undefined;
  const stored = ILLUS_UUID_RE.test(id);
  const inline = ILLUS_INLINE_RE.test(id) && Boolean(dataUrl);
  if (!stored && !inline) return undefined;
  const rawAlt =
    typeof value.alt === 'string'
      ? value.alt.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300)
      : '';
  const alt = rawAlt || '문제 상황을 나타낸 흑백 선화 삽화';
  const safeDim = (raw: unknown, fallback: number): number => {
    const n = typeof raw === 'number' ? Math.round(raw) : Number.parseInt(String(raw ?? ''), 10);
    return Number.isFinite(n) && n >= 64 && n <= 4096 ? n : fallback;
  };
  const width = safeDim(value.width, 900);
  const height = safeDim(value.height, 600);
  const mimeType =
    typeof value.mimeType === 'string' && ILLUS_MIMES.has(value.mimeType)
      ? (value.mimeType as PublicItemIllustration['mimeType'])
      : undefined;
  return {
    id,
    alt,
    width,
    height,
    ...(mimeType ? { mimeType } : {}),
    ...(!stored && dataUrl ? { dataUrl } : {}),
  };
}

/** A JSON value as storage and the wire would return it, so the room's copy and a browser's copy are equal. */
function jsonCopy(value: unknown): unknown {
  try {
    const json = JSON.stringify(value);
    return typeof json === 'string' ? JSON.parse(json) : undefined;
  } catch {
    return undefined;
  }
}

function readPoints(value: unknown): ExamPoints | undefined {
  return value === 2 || value === 3 || value === 4 ? value : undefined;
}

function readBox(value: unknown): ExamBox | undefined {
  if (!isRecord(value) || (value.kind !== 'conditions' && value.kind !== 'statements')) return undefined;
  if (!Array.isArray(value.items)) return undefined;
  const items = value.items.map(trimmed).filter(Boolean);
  return items.length ? { kind: value.kind, items } : undefined;
}

/** `{ id, text }` and nothing else of a choice; a choice without text is not printed. */
function readChoices(value: unknown): Array<{ id: string; text: string }> | undefined {
  if (!Array.isArray(value)) return undefined;
  const choices: Array<{ id: string; text: string }> = [];
  value.forEach((entry, index) => {
    if (!isRecord(entry)) return;
    const text = trimmed(entry.text);
    if (!text) return;
    const id = typeof entry.id === 'string' && entry.id ? entry.id : typeof entry.id === 'number' ? String(entry.id) : String(index + 1);
    choices.push({ id, text });
  });
  return choices.length ? choices : undefined;
}

function build(fields: PrintedFields): SheetItem | null {
  const stem = trimmed(fields.stem);
  if (!stem) return null;
  const number = typeof fields.number === 'number' && Number.isFinite(fields.number) ? String(fields.number) : trimmed(fields.number);
  const item: SheetItem = number ? { heading: fields.heading, number, stem } : { heading: fields.heading, stem };
  const points = readPoints(fields.points);
  if (points) item.points = points;
  const box = readBox(fields.box);
  if (box) item.box = box;
  const figure = isRecord(fields.figure) ? jsonCopy(fields.figure) : undefined;
  if (isRecord(figure)) {
    item.figure = figure as unknown as SheetItem['figure'];
    const presentation = fields.figurePresentation === undefined ? undefined : jsonCopy(fields.figurePresentation);
    if (presentation !== undefined && presentation !== null) item.figurePresentation = presentation;
  } else {
    const illustration = readIllustration(fields.illustration);
    if (illustration) {
      item.illustration = illustration;
    } else {
      // Words for a figure are printed only when there is no figure or illustration.
      const words = trimmed(fields.figureText);
      if (words) item.figureText = words;
    }
  }
  const choices = readChoices(fields.choices);
  if (choices) item.choices = choices;
  return item;
}

/* ──────────────────────────────────────────────────────────────────────── constructors ── */

/**
 * The item of one pad slot of a receipt, or null when the receipt has no such item. Give it a snapshot that
 * went through `pickStudentSafeSnapshot`; it reads only the printed fields either way.
 *
 * `problem`: heading 「핵심 문제」, the problem text with ①~⑤ written inside it split off into choices, the
 * problem's figure (or its words when there is no figure). `reconstructed`: heading
 * 「<난이도 이름> · 재구성 문항」, the prompt, box, 배점, figure (or its words), and the choices with text; an item
 * with no such choice whose prompt carries ①~⑤ gets them split off by the same rule as the core problem.
 */
export function sheetItemFromSnapshot(snapshot: Partial<ReceiptSnapshot> | null | undefined, slot: LiveItemKey): SheetItem | null {
  if (!isRecord(snapshot)) return null;
  if (slot === 'problem') {
    const text = trimmed(snapshot.problemText);
    if (!text) return null;
    const split = splitInlineChoices(text);
    return build({
      heading: CORE_HEADING,
      stem: split.stem,
      figure: snapshot.problemFigure,
      figurePresentation: snapshot.problemFigurePresentation,
      illustration: snapshot.problemIllustration,
      figureText: snapshot.problemFigureText,
      choices: split.choices,
    });
  }
  if (slot === 'reconstructed') {
    const source = snapshot.reconstructedItem;
    if (!isRecord(source)) return null;
    const label = trimmed(source.difficultyLabel);
    // An item without choices of its own whose prompt carries ①~⑤ (a problem read from a photo) prints them
    // as choices, as the exam item on every other screen does.
    const own = readChoices(source.choices);
    const split = own ? null : splitInlineChoices(trimmed(source.prompt));
    const inline = split && split.choices.length > 0 ? split : null;
    return build({
      heading: label ? `${label} · ${VARIANT_HEADING}` : VARIANT_HEADING,
      stem: inline ? inline.stem : source.prompt,
      points: source.points,
      box: source.box,
      figure: source.figure,
      figurePresentation: source.figurePresentation,
      illustration: source.illustration,
      figureText: source.figureText,
      choices: own ?? inline?.choices,
    });
  }
  return null;
}

/** The items of every pad slot the receipt has. */
export function sheetItemsFromSnapshot(snapshot: Partial<ReceiptSnapshot> | null | undefined): Partial<Record<LiveItemKey, SheetItem>> {
  const items: Partial<Record<LiveItemKey, SheetItem>> = {};
  const problem = sheetItemFromSnapshot(snapshot, 'problem');
  if (problem) items.problem = problem;
  const reconstructed = sheetItemFromSnapshot(snapshot, 'reconstructed');
  if (reconstructed) items.reconstructed = reconstructed;
  return items;
}

/**
 * The item being practised on the R pad: the same printed fields, choices only for a multiple-choice item,
 * heading and number from the caller. null when the item has no prompt.
 */
export function sheetItemFromVariant(
  item: Pick<ReconstructedItem, 'prompt' | 'box' | 'points' | 'figure' | 'figurePresentation' | 'figureText' | 'choices' | 'responseKind'> & {
    illustration?: ReconstructedItem['illustration'];
  },
  opts: { heading: string; number?: number | string },
): SheetItem | null {
  if (!isRecord(item)) return null;
  return build({
    heading: trimmed(opts?.heading) || VARIANT_HEADING,
    number: opts?.number,
    stem: item.prompt,
    points: item.points,
    box: item.box,
    figure: item.figure,
    figurePresentation: item.figurePresentation,
    illustration: item.illustration,
    figureText: item.figureText,
    choices: item.responseKind === 'multiple-choice' ? item.choices : undefined,
  });
}

/* ──────────────────────────────────────────────────────────────────────────────── hash ── */

/** JSON with object keys sorted and absent values left out: the same text whatever order the keys came in. */
function canonical(value: unknown, depth = 0): string {
  if (value === null || value === undefined || depth > 64) return 'null';
  if (typeof value === 'bigint') return JSON.stringify(String(value));
  if (typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((entry) => canonical(entry, depth + 1)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined && typeof record[key] !== 'function' && typeof record[key] !== 'symbol')
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(record[key], depth + 1)}`).join(',')}}`;
}

/** 64 bits of a string as 16 hex characters (cyrb53's two 32-bit lanes, both kept). Not cryptographic. */
function hash64(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
  return hex(h2) + hex(h1);
}

/**
 * 16 hex characters, independent of key order. A consistency check, not a security feature.
 *
 * It covers every printed field (heading, number, stem, 배점, box kind and entries, figure and its
 * presentation, figure words, each choice's id and text, in order) and nothing else. An absent field, null and
 * an empty one (no number, no box entries, no choices) hash the same, because they print the same.
 */
export function sheetItemHash(item: SheetItem): string {
  const source = (isRecord(item) ? item : {}) as Partial<SheetItem>;
  const box = isRecord(source.box) && Array.isArray(source.box.items) && source.box.items.length ? [source.box.kind, source.box.items] : null;
  const choices = Array.isArray(source.choices) && source.choices.length ? source.choices.map((choice) => [choice?.id ?? '', choice?.text ?? '']) : null;
  const illustration = !source.figure ? readIllustration(source.illustration) : undefined;
  const parts: unknown[] = [
    'sheet-item',
    source.heading || '',
    source.number || '',
    source.stem || '',
    source.points || null,
    box,
    source.figure ?? null,
    source.figurePresentation ?? null,
    source.figureText || '',
    choices,
  ];
  if (illustration) parts.push(illustration);
  return hash64(canonical(parts));
}
