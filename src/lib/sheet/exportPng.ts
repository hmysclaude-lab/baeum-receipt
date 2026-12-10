/**
 * 「그림으로 저장」: the printed item and the ink on it as one PNG (contract 5.8). Browser only.
 */
import type { VariantStroke } from '../../types/domain.ts';
import type { SheetNote } from './types.ts';

// STUB(sheet): leaf 1.2.1 — final signature, no body yet. It rejects (the pad's export button, which does not
// exist yet, answers a rejection with 「그림으로 저장하지 못했어요. 다시 시도해 주세요.」).
export function exportSheetPng(opts: {
  /** `.atx-pad-sheet-content` */
  content: HTMLElement;
  sheet: SheetNote;
  strokes: readonly VariantStroke[];
  pages: number;
  /** File name without extension. */
  name: string;
  drawStroke: (ctx: CanvasRenderingContext2D, stroke: VariantStroke, unitPx: number) => void;
}): Promise<void> {
  void opts;
  return Promise.reject(new Error('exportSheetPng is not built yet (leaf 1.2.1)'));
}
