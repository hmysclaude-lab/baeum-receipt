import { memo, type NamedExoticComponent } from 'react';
import type { SheetNote } from '../../lib/sheet/types.ts';
import '../../styles/sheet-font-v1.css';

/**
 * The item of a sheet drawn from its stored lines, 1000 px wide (the pad scales it): every line a fixed block,
 * every height from the stored numbers (contract 3.3-7). The one accessible copy of the item (5.9).
 */
// STUB(sheet): leaf 1.2.1 — final name and props, renders nothing yet. It already imports the sheet font, so
// the build carries the faces as soon as a screen imports this file; `exam-sheet-v1.css` comes with the renderer.
export const ExamSheet: NamedExoticComponent<{ sheet: SheetNote }> = memo(function ExamSheet(_props: { sheet: SheetNote }) {
  return null;
});
