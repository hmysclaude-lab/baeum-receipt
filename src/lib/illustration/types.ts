/**
 * Pure shared illustration types, sanitizers, URL builders and binary image header sniffing.
 * Zero React/DOM/Node dependencies: safe to import from both browser and Cloudflare Workers.
 */

export type IllustrationSource = 'local-gpt-image-2' | 'vertex-gemini-image' | 'byok-gemini-image';

/** How the teacher or pipeline wants a problem's visual to be produced. */
export type VisualDrawMode = 'auto' | 'figure' | 'illustration';

/** Stored reference to a generated CSAT-style monochrome exam illustration. */
export interface ItemIllustration {
  /** UUID stored in Supabase Storage (`item-illustrations`), or `inline-*` only in offline/test fixtures. */
  id: string;
  /** Student-safe Korean accessible description (no answer/intermediate value leaks). */
  alt: string;
  width: number;
  height: number;
  mimeType?: 'image/png' | 'image/webp' | 'image/jpeg';
  /** Teacher-only English scene prompt (stripped from student receipt snapshots and printed sheets). */
  prompt?: string;
  source?: IllustrationSource;
  /** Optional inline data URL ONLY for offline/test fixtures when Supabase Storage is unconfigured. */
  dataUrl?: string;
}

/** Student-safe projection stored in public receipt snapshots and printed sheets (no `prompt`, no `source`). */
export interface PublicItemIllustration {
  id: string;
  alt: string;
  width: number;
  height: number;
  mimeType?: 'image/png' | 'image/webp' | 'image/jpeg';
  dataUrl?: string;
}

/** Authoring model's plan for generating a comprehension-aid situation illustration instead of an ati-figure/1 math diagram. */
export interface IllustrationPlan {
  needed: boolean;
  /** True only when the stem cannot be solved without seeing the picture; false means text-complete fallback is valid. */
  required: boolean;
  /**
   * Teacher/pipeline-only pedagogical goal (never exposed to student receipts):
   * which specific condition, spatial constraint, motion/direction, or action mechanic this picture helps clarify.
   */
  comprehensionGoal?: string;
  /**
   * Teacher/pipeline-only positive condition anchors (1~4 items):
   * concrete given conditions, actions, or prop placements that MUST be clearly readable in the illustration.
   */
  mustShow?: string[];
  /**
   * Teacher/pipeline-only spoiler-prevention list (1~4 items):
   * unknowns, final solved states, countable unknown quantities, or answer-revealing visual ratios that MUST be concealed.
   */
  mustHide?: string[];
  /** English scene description (2~5 sentences) fed into GPT Image 2 or Gemini Image. */
  scene: string;
  /** Exact minimal numbers/symbols allowed inside the illustration (e.g. card numbers); empty means strictly no text. */
  allowedText?: string;
  /** Student-safe Korean alt text (<= 300 chars). */
  alt: string;
}

export const ILLUSTRATION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const INLINE_ILLUSTRATION_ID_RE = /^inline-[a-z0-9_-]{4,48}$/i;
const SAFE_DATA_URL_RE = /^data:image\/(?:png|webp|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;
const VALID_SOURCES: ReadonlySet<string> = new Set(['local-gpt-image-2', 'vertex-gemini-image', 'byok-gemini-image']);
const VALID_MIMES: ReadonlySet<string> = new Set(['image/png', 'image/webp', 'image/jpeg']);

export const MAX_ILLUSTRATION_DATA_URL_CHARS = 550_000;
export const MAX_ILLUSTRATION_ALT_CHARS = 300;
export const MAX_ILLUSTRATION_PROMPT_CHARS = 1_500;

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function cleanText(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  return v
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function safeDim(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? Math.round(v) : Number.parseInt(String(v ?? ''), 10);
  if (!Number.isFinite(n) || n < 64 || n > 4096) return fallback;
  return n;
}

export function isValidIllustrationId(id: unknown): id is string {
  return typeof id === 'string' && (ILLUSTRATION_UUID_RE.test(id) || INLINE_ILLUSTRATION_ID_RE.test(id));
}

export function isStoredIllustrationUuid(id: unknown): id is string {
  return typeof id === 'string' && ILLUSTRATION_UUID_RE.test(id);
}

export function sanitizeDataUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ILLUSTRATION_DATA_URL_CHARS) return undefined;
  return SAFE_DATA_URL_RE.test(trimmed) ? trimmed : undefined;
}

/** Validates and cleans an ItemIllustration (teacher workspace). Returns null if unusable. */
export function sanitizeIllustration(raw: unknown): ItemIllustration | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const dataUrl = sanitizeDataUrl(raw.dataUrl);
  const stored = ILLUSTRATION_UUID_RE.test(id);
  const inline = INLINE_ILLUSTRATION_ID_RE.test(id) && Boolean(dataUrl);
  if (!stored && !inline) return null;

  const alt = cleanText(raw.alt, MAX_ILLUSTRATION_ALT_CHARS) || '문제 상황을 나타낸 흑백 선화 삽화';
  const width = safeDim(raw.width, 900);
  const height = safeDim(raw.height, 600);
  const mimeType =
    typeof raw.mimeType === 'string' && VALID_MIMES.has(raw.mimeType)
      ? (raw.mimeType as ItemIllustration['mimeType'])
      : undefined;
  const prompt = cleanText(raw.prompt, MAX_ILLUSTRATION_PROMPT_CHARS) || undefined;
  const source =
    typeof raw.source === 'string' && VALID_SOURCES.has(raw.source)
      ? (raw.source as IllustrationSource)
      : undefined;

  return {
    id,
    alt,
    width,
    height,
    ...(mimeType ? { mimeType } : {}),
    ...(prompt ? { prompt } : {}),
    ...(source ? { source } : {}),
    // Never keep inline dataUrl alongside a real stored UUID (prevents DB/receipt bloat).
    ...(!stored && dataUrl ? { dataUrl } : {}),
  };
}

/** Student-safe illustration object for public receipt snapshots and printed sheets. */
export function sanitizePublicIllustration(raw: unknown): PublicItemIllustration | null {
  const full = sanitizeIllustration(raw);
  if (!full) return null;
  return {
    id: full.id,
    alt: full.alt,
    width: full.width,
    height: full.height,
    ...(full.mimeType ? { mimeType: full.mimeType } : {}),
    ...(full.dataUrl ? { dataUrl: full.dataUrl } : {}),
  };
}

function cleanTextList(v: unknown, maxItems: number, maxLen: number): string[] {
  if (typeof v === 'string') {
    const single = cleanText(v, maxLen);
    return single ? [single] : [];
  }
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of v) {
    const cleaned = cleanText(entry, maxLen);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

/** Validates an author model's illustrationPlan object. Returns null if not needed or empty. */
export function sanitizeIllustrationPlan(raw: unknown): IllustrationPlan | null {
  if (!isRecord(raw)) return null;
  if (raw.needed === false) return null;
  const scene = cleanText(raw.scene, 1_400);
  if (!scene) return null;
  const comprehensionGoal = cleanText(raw.comprehensionGoal, 280);
  const mustShow = cleanTextList(raw.mustShow, 4, 180);
  const mustHide = cleanTextList(raw.mustHide, 4, 180);
  const allowedText = cleanText(raw.allowedText, 120);
  const alt = cleanText(raw.alt, MAX_ILLUSTRATION_ALT_CHARS) || '문제 상황을 나타낸 흑백 선화 삽화';
  return {
    needed: true,
    required: raw.required === true,
    ...(comprehensionGoal ? { comprehensionGoal } : {}),
    ...(mustShow.length ? { mustShow } : {}),
    ...(mustHide.length ? { mustHide } : {}),
    scene,
    ...(allowedText ? { allowedText } : {}),
    alt,
  };
}

/** Same-origin URL for an illustration (teacher auth route, student receipt route, or inline dataUrl). */
export function illustrationApiPath(
  illustration: Pick<ItemIllustration, 'id' | 'dataUrl'>,
  opts?: { receiptToken?: string | null },
): string | null {
  if (illustration.dataUrl && SAFE_DATA_URL_RE.test(illustration.dataUrl)) {
    return illustration.dataUrl;
  }
  if (!ILLUSTRATION_UUID_RE.test(illustration.id)) return null;
  const token = (opts?.receiptToken || '').trim();
  if (token) {
    return `/api/public/receipts/${encodeURIComponent(token)}/illustrations/${encodeURIComponent(illustration.id)}`;
  }
  return `/api/illustrations/${encodeURIComponent(illustration.id)}`;
}

/**
 * Pure binary header parser for PNG, WebP (VP8/VP8L/VP8X) and JPEG SOF dimensions.
 * Safe in Cloudflare Workers without Canvas or ImageMagick.
 */
export function sniffImageDimensions(
  bytes: Uint8Array,
): { mimeType: 'image/png' | 'image/webp' | 'image/jpeg'; ext: 'png' | 'webp' | 'jpg'; width: number; height: number } | null {
  if (bytes.length < 24) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width/height at offsets 16..23
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width >= 64 && width <= 4096 && height >= 64 && height <= 4096) {
      return { mimeType: 'image/png', ext: 'png', width, height };
    }
    return null;
  }

  // WebP: RIFF .... WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50 &&
    bytes.length >= 30
  ) {
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let width = 0;
    let height = 0;
    if (chunk === 'VP8X' && bytes.length >= 30) {
      width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
    } else if (chunk === 'VP8 ' && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      width = view.getUint16(26, true) & 0x3fff;
      height = view.getUint16(28, true) & 0x3fff;
    } else if (chunk === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
      const b0 = bytes[21];
      const b1 = bytes[22];
      const b2 = bytes[23];
      const b3 = bytes[24];
      width = 1 + (((b1 & 0x3f) << 8) | b0);
      height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
    }
    if (width >= 64 && width <= 4096 && height >= 64 && height <= 4096) {
      return { mimeType: 'image/webp', ext: 'webp', width, height };
    }
    return null;
  }

  // JPEG: FF D8 FF ... scan SOF0..SOF3 markers
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) break;
      const marker = bytes[offset + 1];
      if (marker === 0xd9 || marker === 0xda) break;
      const len = view.getUint16(offset + 2, false);
      if (len < 2 || offset + 2 + len > bytes.length) break;
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb)) {
        const height = view.getUint16(offset + 5, false);
        const width = view.getUint16(offset + 7, false);
        if (width >= 64 && width <= 4096 && height >= 64 && height <= 4096) {
          return { mimeType: 'image/jpeg', ext: 'jpg', width, height };
        }
        return null;
      }
      offset += 2 + len;
    }
  }

  return null;
}
