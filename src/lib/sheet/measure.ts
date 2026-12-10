/**
 * Lays an item out in the browser (contract 3.3): waits for the sheet font, measures every unit alone in an
 * off-screen box that is inside no transform, chooses the lines with `breakSheetLines`, and returns what a note
 * stores. Browser only. Results are kept by item hash for the life of the page.
 */
import type { SheetItem, SheetLayout } from './types.ts';

// STUB(sheet): leaf 1.2.1 — final signature, no body yet. Nothing calls it while the hooks of usePadSheet.ts
// are stubs; it rejects so that a caller wired too early fails loudly instead of storing a made-up layout.
export function measureSheet(item: SheetItem, opts?: { fontWaitMs?: number }): Promise<{ layout: SheetLayout; fontsOk: boolean }> {
  void item;
  void opts;
  return Promise.reject(new Error('measureSheet is not built yet (leaf 1.2.1)'));
}
