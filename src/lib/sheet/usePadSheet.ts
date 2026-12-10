/**
 * What the screens call to learn which paper a pad has (contract 4.3, 4.5, 6.2): the room's sheet for a live
 * pad, the frozen record or the draft for the R practice pad, or blank paper as before.
 */
import type { VariantAttemptState, VariantStroke } from '../../types/domain.ts';
import type { LiveItemKey, LiveRoomState } from '../live/protocol.ts';
import type { LiveSolutionApi } from '../live/useLiveSolution.ts';
import type { SheetItem, SheetNote } from './types.ts';

export type PadPaperMode = 'loading' | 'preparing' | 'sheet' | 'blank' | 'reload';

export interface PadPaper {
  mode: PadPaperMode;
  /** The sheet to draw: the room's (or the frozen one), or the draft while preparing. null for blank, loading, reload. */
  sheet: SheetNote | null;
  /** Ink may be written now. */
  canWrite: boolean;
  /** The item given as `source` differs from the one printed. */
  changed: boolean;
}

// STUB(sheet): leaf 1.2.1 — every live pad is blank paper, as before the sheet. The two constants keep the
// result's identity stable between renders.
const BLANK_WRITABLE: PadPaper = Object.freeze({ mode: 'blank', sheet: null, canWrite: true, changed: false });
const BLANK_WAITING: PadPaper = Object.freeze({ mode: 'blank', sheet: null, canWrite: false, changed: false });

/**
 * `source`: the receipt's item for this slot (student: sheetItemFromSnapshot(snapshot, slot); teacher:
 * workspace?.sheetItems?.[slot]); undefined while it is not loaded yet, null when the slot has no item.
 * Call it once per slot per page, in a component of its own when slots are rendered in a loop.
 * `fallbackState`: a room state to read while the socket has none (the teacher's workspace).
 */
export function useLivePadSheet(
  live: LiveSolutionApi,
  item: LiveItemKey,
  source: SheetItem | null | undefined,
  opts?: { fallbackState?: LiveRoomState | null },
): PadPaper {
  // STUB(sheet): leaf 1.2.1 — mode "blank", no sheet, writable once the socket has state.
  void item;
  void source;
  void opts;
  return live.state ? BLANK_WRITABLE : BLANK_WAITING;
}

export interface PracticePaper extends PadPaper {
  /** Pages to give the pad; undefined on a blank pad (one page and no 「종이 추가」, as today). */
  pages: number | undefined;
  /** What to store for the pad's onChange: freezes the draft with the first stroke, drops the record when emptied. */
  commit: (next: VariantStroke[]) => Partial<VariantAttemptState>;
  addPage: () => Partial<VariantAttemptState>;
  /** 「새 종이로 바꾸기」. */
  reset: () => Partial<VariantAttemptState>;
}

// STUB(sheet): leaf 1.2.1 — the R practice pad is blank paper, as before the sheet: one page, no 「종이 추가」,
// and the pad's onChange stores the strokes and nothing else.
const BLANK_PRACTICE: PracticePaper = Object.freeze({
  mode: 'blank',
  sheet: null,
  canWrite: true,
  changed: false,
  pages: undefined,
  commit: (next: VariantStroke[]): Partial<VariantAttemptState> => ({ strokes: next }),
  addPage: (): Partial<VariantAttemptState> => ({}),
  reset: (): Partial<VariantAttemptState> => ({ strokes: [], sheet: undefined, pages: undefined }),
});

export function usePracticeSheet(
  source: SheetItem | null,
  attempt: Pick<VariantAttemptState, 'strokes' | 'sheet' | 'pages'>,
): PracticePaper {
  // STUB(sheet): leaf 1.2.1 — blank paper whatever the item and the attempt hold.
  void source;
  void attempt;
  return BLANK_PRACTICE;
}
