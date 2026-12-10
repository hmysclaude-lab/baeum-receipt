/**
 * Atimath PracticeCanvas parity for the Reflect scratchpad: tool metadata, palettes, widths, the physical
 * R/G/B colour keys (Korean 2-set ㄱ/ㅎ/ㅠ included), the tool shortcut map and the "is the user typing" test.
 * Ported from atimath src/canvas/{canvasToolbar,inkColorKeys,canvasShortcuts,inkColorMemory}.ts. Pure; no DOM writes.
 */

export type PadTool =
  | 'hand'
  | 'select'
  | 'pen'
  | 'highlighter'
  | 'eraser'
  | 'rect'
  | 'diamond'
  | 'ellipse'
  | 'arrow'
  | 'line'
  | 'text';

export type PaperMode = 'grid' | 'lined' | 'blank';

export interface PadToolMeta {
  id: PadTool;
  label: string;
  shortcut: string;
}

export const PAD_TOOLS: Readonly<Record<PadTool, PadToolMeta>> = {
  hand: { id: 'hand', label: '손', shortcut: 'H/5/0/Esc' },
  select: { id: 'select', label: '선택', shortcut: 'V/1' },
  rect: { id: 'rect', label: '사각형', shortcut: 'Shift+R' },
  diamond: { id: 'diamond', label: '다이아몬드', shortcut: 'D' },
  ellipse: { id: 'ellipse', label: '타원', shortcut: 'O' },
  arrow: { id: 'arrow', label: '화살표', shortcut: 'A' },
  line: { id: 'line', label: '선', shortcut: 'L/6' },
  pen: { id: 'pen', label: '그리기', shortcut: 'B/P/2/7' },
  highlighter: { id: 'highlighter', label: '형광펜', shortcut: 'Shift+G/3' },
  text: { id: 'text', label: '텍스트', shortcut: 'T/8' },
  eraser: { id: 'eraser', label: '지우개', shortcut: 'E/4' },
};

/** The pill keeps the four tools used most; hand (move) and the rest live in 「도구 더 보기」. */
export const PRIMARY_TOOLS: readonly PadTool[] = ['select', 'pen', 'highlighter', 'eraser'];
export const MORE_TOOLS: readonly PadTool[] = ['hand', 'rect', 'diamond', 'ellipse', 'arrow', 'line', 'text'];
export const SHAPE_TOOLS: readonly PadTool[] = ['rect', 'diamond', 'ellipse', 'arrow', 'line'];
export const STYLED_TOOLS: readonly PadTool[] = ['rect', 'diamond', 'ellipse', 'arrow', 'line', 'pen', 'highlighter', 'text'];
/** Unlocked, a finished shape hands over to select (the new shape selected) and the eraser back to the pen. */
export const AUTO_SWITCH_TOOLS: readonly PadTool[] = ['rect', 'diamond', 'ellipse', 'arrow', 'line', 'eraser'];

export const PEN_COLORS: readonly string[] = ['#1e1e1e', '#e03131', '#2f9e44', '#1971c2', '#f08c00', '#2f65d8'];
/** Pastel highlighter colours (yellow, lime, sky, pink, lavender, orange); drawn at 34 % alpha. */
export const HIGHLIGHTER_COLORS: readonly string[] = ['#fff59d', '#c5e1a5', '#b3e5fc', '#f8bbd0', '#d1c4e9', '#ffe0b2'];
export const HIGHLIGHTER_ALPHA = 0.34;

export const PEN_WIDTHS: ReadonlyArray<{ label: string; value: number }> = [
  { label: '가장 얇게', value: 1 },
  { label: '더 얇게', value: 2 },
  { label: '얇게', value: 3 },
  { label: '굵게', value: 6 },
  { label: '매우 굵게', value: 9 },
];
export const PEN_WIDTH_DEFAULT = 3;
export const HIGHLIGHTER_WIDTHS: ReadonlyArray<{ label: string; value: number }> = [
  { label: '얇게', value: 12 },
  { label: '굵게', value: 18 },
  { label: '매우 굵게', value: 24 },
];
export const HIGHLIGHTER_WIDTH_DEFAULT = 18;
/** Height of a width button's sample bar: the thin pens show their real width, thicker ones stay inside the button. */
export const widthPreviewHeight = (value: number) => (value <= 3 ? Math.max(1, value) : Math.min(18, value - 1));

export const ERASER_SIZE_MIN = 6;
export const ERASER_SIZE_MAX = 64;
export const ERASER_SIZE_DEFAULT = 24;

export const ZOOM_MIN = 50;
export const ZOOM_MAX = 250;
export const ZOOM_STEP = 10;

/* ── Physical R/G/B colour keys (inkColorKeys.ts) ─────────────────────────────────────────── */

export type RgbChannel = 'red' | 'green' | 'blue';
export const RGB_CHANNELS: readonly RgbChannel[] = ['red', 'green', 'blue'];
export const RGB_PEN_COLORS: Readonly<Record<RgbChannel, string>> = { red: '#e03131', green: '#2f9e44', blue: '#1971c2' };
export const RGB_HIGHLIGHTER_COLORS: Readonly<Record<RgbChannel, string>> = { red: '#f8bbd0', green: '#c5e1a5', blue: '#b3e5fc' };
export const RGB_KEYS: Readonly<Record<RgbChannel, 'R' | 'G' | 'B'>> = { red: 'R', green: 'G', blue: 'B' };
export const RGB_PEN_NAMES: Readonly<Record<RgbChannel, string>> = { red: '빨강', green: '초록', blue: '파랑' };
export const RGB_HIGHLIGHTER_NAMES: Readonly<Record<RgbChannel, string>> = { red: '분홍', green: '연두', blue: '하늘' };

const RGB_BY_CODE: Readonly<Record<string, RgbChannel>> = { KeyR: 'red', KeyG: 'green', KeyB: 'blue' };
const RGB_BY_KEY: Readonly<Record<string, RgbChannel>> = { r: 'red', g: 'green', b: 'blue', 'ㄱ': 'red', 'ㅎ': 'green', 'ㅠ': 'blue' };

type KeyLike = Pick<KeyboardEvent, 'key' | 'code' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'altKey' | 'isComposing' | 'keyCode'> & {
  getModifierState?: (key: string) => boolean;
};

/** The colour channel a key asks for, or null while composing, with any modifier, or for any other key. */
export function rgbKey(event: KeyLike): RgbChannel | null {
  if (event.isComposing || event.keyCode === 229 || event.key === 'Process') return null;
  if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return null;
  try {
    if (event.getModifierState?.('AltGraph')) return null;
  } catch {
    /* old engines */
  }
  if (event.code) return RGB_BY_CODE[event.code] ?? null;
  return RGB_BY_KEY[(event.key ?? '').toLowerCase()] ?? null;
}

/** Which R/G/B key reaches this swatch (for badges, titles and aria-keyshortcuts), or null. */
export function rgbChannelOf(color: string, highlighter: boolean): RgbChannel | null {
  const map = highlighter ? RGB_HIGHLIGHTER_COLORS : RGB_PEN_COLORS;
  return RGB_CHANNELS.find((channel) => map[channel].toLowerCase() === color.toLowerCase()) ?? null;
}

/* ── Tool letters (canvasToolbar.ts canvasShortcutMap) ────────────────────────────────────── */

// Plain physical R/G/B are colour keys first; the r/g/b letters below answer with Shift (Shift+R rect, Shift+G
// highlighter, Shift+B pen) and on layouts that put those letters on other physical keys.
const SHORTCUT_MAP: Readonly<Record<string, PadTool>> = {
  h: 'hand',
  v: 'select',
  '1': 'select',
  r: 'rect',
  '2': 'pen',
  d: 'diamond',
  '3': 'highlighter',
  o: 'ellipse',
  '4': 'eraser',
  a: 'arrow',
  '5': 'hand',
  l: 'line',
  '6': 'line',
  b: 'pen',
  p: 'pen',
  '7': 'pen',
  g: 'highlighter',
  t: 'text',
  '8': 'text',
  e: 'eraser',
  '0': 'hand',
  escape: 'hand',
};

/** The tool a key names. Letters fall back to the physical key so the Korean 2-set layout reaches them too. */
export function shortcutTool(event: Pick<KeyboardEvent, 'key' | 'code'>): PadTool | null {
  const key = (event.key ?? '').toLowerCase();
  if (SHORTCUT_MAP[key]) return SHORTCUT_MAP[key];
  const letter = /^Key([A-Z])$/.exec(event.code ?? '');
  if (letter && !/^[a-z0-9]$/.test(key)) return SHORTCUT_MAP[letter[1].toLowerCase()] ?? null;
  return null;
}

/** Physical letter for chords (Ctrl/⌘+Z/Y/A/C/V) that also works on the Korean layout. */
export function chordLetter(event: Pick<KeyboardEvent, 'key' | 'code'>): string {
  const letter = /^Key([A-Z])$/.exec(event.code ?? '');
  return letter ? letter[1].toLowerCase() : (event.key ?? '').toLowerCase();
}

const TYPING = 'input, textarea, select, math-field, [contenteditable]:not([contenteditable="false"]), [role="textbox"]';

/** True while a key is meant for text: inputs, textareas, selects, contenteditable, textboxes and MathLive fields. */
export function isTypingTarget(event: Pick<Event, 'target'> & { composedPath?: () => EventTarget[] }): boolean {
  let origin: EventTarget | null | undefined;
  try {
    origin = event.composedPath?.()[0];
  } catch {
    origin = null;
  }
  for (const node of [origin, event.target]) {
    if (!node || (node as Node).nodeType !== 1) continue;
    const element = node as HTMLElement;
    if (element.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT', 'MATH-FIELD'].includes(element.tagName)) return true;
    if (element.closest?.(TYPING)) return true;
  }
  return false;
}

/* ── Remembered colour / width / paper (inkColorMemory.ts) ────────────────────────────────── */

const MEMORY_KEY = 'baeum:scratchpad:ink:v1';
const HEX = /^#[\da-f]{6}$/i;

export interface InkMemory {
  penColor?: string;
  highlighterColor?: string;
  penWidth?: number;
  highlighterWidth?: number;
  paper?: PaperMode;
  eraserSize?: number;
  penOnly?: boolean;
}

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readInkMemory(): InkMemory {
  try {
    const raw = storage()?.getItem(MEMORY_KEY);
    const value = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    if (!value || typeof value !== 'object') return {};
    const out: InkMemory = {};
    if (typeof value.penColor === 'string' && HEX.test(value.penColor) && PEN_COLORS.includes(value.penColor)) out.penColor = value.penColor;
    if (typeof value.highlighterColor === 'string' && HIGHLIGHTER_COLORS.includes(value.highlighterColor)) {
      out.highlighterColor = value.highlighterColor;
    }
    if (typeof value.penWidth === 'number' && PEN_WIDTHS.some((w) => w.value === value.penWidth)) out.penWidth = value.penWidth;
    if (typeof value.highlighterWidth === 'number' && HIGHLIGHTER_WIDTHS.some((w) => w.value === value.highlighterWidth)) {
      out.highlighterWidth = value.highlighterWidth;
    }
    if (value.paper === 'grid' || value.paper === 'lined' || value.paper === 'blank') out.paper = value.paper;
    if (
      typeof value.eraserSize === 'number' &&
      Number.isInteger(value.eraserSize) &&
      value.eraserSize >= ERASER_SIZE_MIN &&
      value.eraserSize <= ERASER_SIZE_MAX
    ) {
      out.eraserSize = value.eraserSize;
    }
    if (typeof value.penOnly === 'boolean') out.penOnly = value.penOnly;
    return out;
  } catch {
    return {};
  }
}

export function writeInkMemory(patch: InkMemory) {
  try {
    storage()?.setItem(MEMORY_KEY, JSON.stringify({ ...readInkMemory(), ...patch }));
  } catch {
    /* storage is optional */
  }
}

/** The cheat-sheet rows shown by the '?' popover. */
export const SHORTCUT_SHEET: ReadonlyArray<{ group: string; rows: ReadonlyArray<[string, string]> }> = [
  {
    group: '도구',
    rows: [
      ['V / 1', '선택'],
      ['B · P / 2 · 7', '그리기(펜)'],
      ['Shift+G / 3', '형광펜'],
      ['E / 4', '지우개'],
      ['H / 5 / 0 / Esc', '손(이동)'],
      ['Shift+R', '사각형'],
      ['D', '다이아몬드'],
      ['O', '타원'],
      ['A', '화살표'],
      ['L / 6', '선'],
      ['T / 8', '텍스트'],
      ['Q', '도구 유지 잠금'],
    ],
  },
  {
    group: '색상',
    rows: [
      ['R · G · B', '펜 빨강 · 초록 · 파랑'],
      ['형광펜 중 R · G · B', '분홍 · 연두 · 하늘'],
    ],
  },
  {
    group: '편집 · 보기',
    rows: [
      ['Ctrl/⌘+Z', '실행 취소'],
      ['Ctrl/⌘+Shift+Z · Ctrl+Y', '다시 실행'],
      ['Ctrl/⌘+C · V', '복사 · 붙여넣기'],
      ['Ctrl/⌘+A', '모두 선택'],
      ['Delete · Backspace', '선택 삭제'],
      ['Space 누른 채 끌기', '임시 이동'],
      ['Ctrl/⌘+휠 · 두 손가락', '확대/축소'],
      ['모서리 끌기 · Shift', '선택 크기 조절 · 자유 비율'],
      ['Shift (도형)', '정비율 · 45° 고정'],
    ],
  },
];
