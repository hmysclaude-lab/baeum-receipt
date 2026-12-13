/**
 * 「그림으로 저장」: the printed item and the ink on it as one PNG (contract 5.8). Browser only.
 *
 * The sheet content is cloned into a 1000-px box without transforms and drawn by `html2canvas` (lab E6: the same
 * picture as the browser's own, KaTeX and the bundled font included); the strokes are drawn on top with the
 * pad's own `drawStroke`, on white, without grid or ruled lines. The picture runs from the top of the paper to
 * `max(h, lowest ink) + 60` (at most the paper) at `k = min(2, sqrt(14 000 000 / (1000 × height)))` px per unit,
 * i.e. 2000 px wide whenever that fits a phone's canvas limit. Rejects on failure; the caller tells the user.
 */
import { SHEET_FONT, sheetPrintedText } from '../../components/sheet/sheetMarkup.ts';
import type { VariantStroke } from '../../types/domain.ts';
import { withHtml2canvasBaseline } from './html2canvasBaseline.ts';
import { SHEET_LOGICAL_W, type SheetNote } from './types.ts';
import { SHEET_V1 } from './v1.ts';

/** Room under the item or the lowest ink, in units. */
const MARGIN_BELOW = 60;
/** At most this long for the copy's fonts before it is drawn with what it has. */
const FONT_WAIT_MS = 3000;
/** At most this long for cloned illustrations/images to finish decoding before snapshotting. */
const IMAGE_WAIT_MS = 3000;
/** Largest picture in device px a phone's canvas still takes. */
const MAX_PIXELS = 14_000_000;

async function waitForImages(root: ParentNode, maxMs = IMAGE_WAIT_MS): Promise<void> {
  const imgs = Array.from(root.querySelectorAll('img'));
  if (imgs.length === 0) return;
  const waitOne = (img: HTMLImageElement) =>
    new Promise<void>((resolve) => {
      const finish = () => {
        if (typeof img.decode === 'function') {
          img.decode().then(() => resolve(), () => resolve());
        } else {
          resolve();
        }
      };
      if (img.complete) {
        finish();
        return;
      }
      img.addEventListener('load', finish, { once: true });
      img.addEventListener('error', () => resolve(), { once: true });
    });
  await Promise.race([
    Promise.all(imgs.map(waitOne)),
    new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, maxMs))),
  ]);
}

/** The lowest point any stroke reaches, in units (half its width under its lowest point). */
export function lowestInk(strokes: readonly VariantStroke[]): number {
  let lowest = 0;
  for (const stroke of strokes) {
    if (!stroke || !Array.isArray(stroke.points)) continue;
    const width = typeof stroke.width === 'number' && Number.isFinite(stroke.width) ? stroke.width : 0;
    // Highlighters from before the ATIMATH palette are drawn 4.2 times wider.
    const reach = stroke.tool === 'text' ? 0 : stroke.tool === 'highlighter' ? width * 2.1 : width / 2;
    for (const point of stroke.points) {
      if (point && Number.isFinite(point.y)) lowest = Math.max(lowest, point.y + reach);
    }
  }
  return lowest;
}

/** Height in units and scale in px per unit of the picture (5.8). */
export function sheetPngSize(sheet: SheetNote, strokes: readonly VariantStroke[], pages: number): { height: number; scale: number } {
  const pageCount = Math.min(SHEET_V1.maxPages, Math.max(1, Math.round(Number.isFinite(pages) ? pages : 1)));
  const paper = pageCount * SHEET_V1.pageH;
  const height = Math.max(1, Math.ceil(Math.min(paper, Math.max(sheet.layout.h, lowestInk(strokes)) + MARGIN_BELOW)));
  const scale = Math.min(2, Math.sqrt(MAX_PIXELS / (SHEET_LOGICAL_W * height)));
  return { height, scale };
}

/** A file name without characters a file system refuses; never empty. */
function fileName(name: string): string {
  const clean = String(name ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return `${clean || '문제와 풀이'}.png`;
}

function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export async function exportSheetPng(opts: {
  /** `.atx-pad-sheet-content` */
  content: HTMLElement;
  sheet: SheetNote;
  strokes: readonly VariantStroke[];
  pages: number;
  /** File name without extension. */
  name: string;
  drawStroke: (ctx: CanvasRenderingContext2D, stroke: VariantStroke, unitPx: number) => void;
}): Promise<void> {
  const { content, sheet, strokes, pages, name, drawStroke } = opts;
  if (!content || !sheet || typeof document === 'undefined') throw new Error('nothing to save');
  const { height, scale } = sheetPngSize(sheet, strokes, pages);
  const itemH = Math.min(sheet.layout.h, height);

  // The item, unscaled, in a box the user never sees; html2canvas draws it from its own copy of the page, where
  // the box is made visible.
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.setAttribute('data-sheet-export', '');
  host.style.cssText = `position:fixed;left:0;top:0;width:${SHEET_LOGICAL_W}px;visibility:hidden;pointer-events:none;z-index:-1;`;
  const clone = content.cloneNode(true) as HTMLElement;
  clone.style.position = 'relative';
  clone.style.left = '0';
  clone.style.top = '0';
  clone.style.width = `${SHEET_LOGICAL_W}px`;
  clone.style.transform = 'none';
  host.appendChild(clone);
  document.body.appendChild(host);
  try {
    await waitForImages(clone, IMAGE_WAIT_MS);
    const { default: html2canvas } = await import('html2canvas');
    // Words on their own baseline: html2canvas's baseline probe is inline while it draws (html2canvasBaseline.ts).
    const shot = await withHtml2canvasBaseline(() => html2canvas(clone, {
      scale,
      width: SHEET_LOGICAL_W,
      height: itemH,
      backgroundColor: '#ffffff',
      useCORS: true,
      logging: false,
      // html2canvas lays the copy out in a frame of its own: show the box there and wait until the frame has the
      // sheet's faces and KaTeX's, or every line would be placed with another font's metrics.
      onclone: async (doc) => {
        const box = doc.querySelector<HTMLElement>('[data-sheet-export]');
        if (box) box.style.visibility = 'visible';
        doc.querySelectorAll<HTMLElement>('[data-sheet-export] .xs1').forEach((root) => root.setAttribute('data-sheet-fonts', 'ok'));
        const fonts = doc.fonts;
        void doc.body?.offsetHeight;
        const settleFonts = fonts
          ? (async () => {
              try {
                await fonts.load(SHEET_FONT, sheetPrintedText(sheet.item));
              } catch {
                /* drawn with what the frame has */
              }
              await fonts.ready;
            })()
          : Promise.resolve();
        const settleImgs = box ? waitForImages(box, IMAGE_WAIT_MS) : Promise.resolve();
        await Promise.race([
          Promise.all([settleFonts, settleImgs]),
          new Promise((resolve) => setTimeout(resolve, FONT_WAIT_MS)),
        ]);
      },
    }));

    const out = document.createElement('canvas');
    out.width = Math.max(1, Math.round(SHEET_LOGICAL_W * scale));
    out.height = Math.max(1, Math.round(height * scale));
    const ctx = out.getContext('2d');
    if (!ctx) throw new Error('no canvas');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(shot, 0, 0, shot.width, shot.height, 0, 0, out.width, Math.round(itemH * scale));
    ctx.save();
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.beginPath();
    ctx.rect(0, 0, SHEET_LOGICAL_W, height);
    ctx.clip();
    for (const stroke of strokes) drawStroke(ctx, stroke, 1);
    ctx.restore();

    const blob = await new Promise<Blob | null>((resolve) => out.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('no picture');
    download(blob, fileName(name));
  } finally {
    host.remove();
  }
}
