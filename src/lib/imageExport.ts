/**
 * Whole-photo export for the crop dialog's [전체 사용]: the photo at its current quarter-turn rotation, scaled to fit
 * `maxDim`, independent of Cropper's crop box (which is clamped to the visible container and cut the edges of tall,
 * rotated photos in wide layouts — Z Fold unfolded, landscape phones, desktop).
 */

export interface FullExportPlan {
  /** Rotation normalized to 0, 90, 180 or 270 degrees. */
  rotate: 0 | 90 | 180 | 270;
  outWidth: number;
  outHeight: number;
  /** Size to draw the unrotated source at (before rotating around the canvas center). */
  drawWidth: number;
  drawHeight: number;
}

export function planFullExport(naturalWidth: number, naturalHeight: number, rotateDeg: number, maxDim: number): FullExportPlan {
  const quarter = ((Math.round((rotateDeg || 0) / 90) % 4) + 4) % 4;
  const rotate = (quarter * 90) as FullExportPlan['rotate'];
  const sideways = quarter % 2 === 1;
  const rotatedW = sideways ? naturalHeight : naturalWidth;
  const rotatedH = sideways ? naturalWidth : naturalHeight;
  const scale = Math.min(1, maxDim / Math.max(rotatedW, rotatedH, 1));
  return {
    rotate,
    outWidth: Math.max(1, Math.round(rotatedW * scale)),
    outHeight: Math.max(1, Math.round(rotatedH * scale)),
    drawWidth: naturalWidth * scale,
    drawHeight: naturalHeight * scale,
  };
}

/** Draws `img` per `planFullExport` onto a new canvas with a white background (JPEG has no alpha). */
export function renderFullExport(img: HTMLImageElement, rotateDeg: number, maxDim: number): HTMLCanvasElement {
  const plan = planFullExport(img.naturalWidth, img.naturalHeight, rotateDeg, maxDim);
  const canvas = document.createElement('canvas');
  canvas.width = plan.outWidth;
  canvas.height = plan.outHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('이미지 캔버스를 열 수 없습니다.');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, plan.outWidth, plan.outHeight);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.translate(plan.outWidth / 2, plan.outHeight / 2);
  ctx.rotate((plan.rotate * Math.PI) / 180);
  ctx.drawImage(img, -plan.drawWidth / 2, -plan.drawHeight / 2, plan.drawWidth, plan.drawHeight);
  return canvas;
}
