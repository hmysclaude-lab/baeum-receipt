/**
 * What the screens call to learn which paper a pad has (contract 4.3, 4.5, 6.2): the room's sheet for a live
 * pad, the frozen record or the draft for the R practice pad, or blank paper as before.
 *
 * The decisions are the pure functions `resolveLivePadPaper` and `resolvePracticePaper` (tested without a
 * browser); the hooks only gather their inputs, measure a draft (`measureSheet`) and, for a live pad, propose it
 * to the room once (`live.proposeSheet`, which answers a reconnect and the room's 'unavailable' by itself).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { VariantAttemptState, VariantStroke } from '../../types/domain.ts';
import type { LiveItemKey, LiveRoomState } from '../live/protocol.ts';
import type { LiveSolutionApi } from '../live/useLiveSolution.ts';
import { sheetItemHash } from './item.ts';
import { measureSheet } from './measure.ts';
import {
  SHEET_MAX_H,
  SHEET_VERSIONS,
  sheetVersionForItem,
  type SheetItem,
  type SheetLayout,
  type SheetNote,
  type SheetRefusal,
} from './types.ts';
import { SHEET_V1 } from './v1.ts';
import { sanitizeSheetNoteAny, sheetStartPagesForVersion } from './v2.ts';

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

type SheetState = 'unknown' | 'open' | 'sheet' | 'blank';

/* ───────────────────────────────────────────────────────────────────────────── shared ── */

const LOADING: PadPaper = Object.freeze({ mode: 'loading', sheet: null, canWrite: false, changed: false });
const RELOAD: PadPaper = Object.freeze({ mode: 'reload', sheet: null, canWrite: false, changed: false });
const BLANK_WRITABLE: PadPaper = Object.freeze({ mode: 'blank', sheet: null, canWrite: true, changed: false });
const BLANK_LOCKED: PadPaper = Object.freeze({ mode: 'blank', sheet: null, canWrite: false, changed: false });

const notes = new WeakMap<object, SheetNote | null>();

/**
 * A note as received or stored, sanitized once per object (so the same object gives the same note, and the pad
 * that draws it is not redrawn). null for nothing, and for something that is not a note.
 */
function readNote(raw: unknown): SheetNote | null {
  if (!raw || typeof raw !== 'object') return null;
  if (notes.has(raw)) return notes.get(raw) ?? null;
  const note = sanitizeSheetNoteAny(raw);
  notes.set(raw, note);
  // A note read once reads as itself (a frozen draft comes back as `attempt.sheet`): the pad keeps its sheet.
  if (note) notes.set(note, note);
  return note;
}

const drawable = (note: SheetNote) => SHEET_VERSIONS.includes(note.v);

/** The note a measured layout makes, or null when the item cannot have a sheet (too tall, or over a limit). */
function draftNote(item: SheetItem, hash: string, layout: SheetLayout): SheetNote | null {
  if (!(layout.h <= SHEET_MAX_H)) return null;
  const note = sanitizeSheetNoteAny({ v: sheetVersionForItem(item), hash, item, layout });
  if (note) notes.set(note, note);
  return note;
}

/**
 * The draft of `source`: undefined while it is measured (or when there is nothing to measure), null when the
 * item cannot have a sheet, else the note it would be. Follows `source`: a new item is measured again (results
 * are kept by item hash, so going back to an item is immediate).
 */
function useDraft(source: SheetItem | null | undefined, hash: string | null): SheetNote | null | undefined {
  const [done, setDone] = useState<{ hash: string; note: SheetNote | null } | null>(null);
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const want = source && hash ? hash : null;
  const doneHash = done?.hash ?? null;
  useEffect(() => {
    const item = sourceRef.current;
    if (!want || !item || doneHash === want) return undefined;
    let alive = true;
    measureSheet(item).then(
      ({ layout }) => {
        if (alive) setDone({ hash: want, note: draftNote(item, want, layout) });
      },
      () => {
        if (alive) setDone({ hash: want, note: null });
      },
    );
    return () => {
      alive = false;
    };
  }, [want, doneHash]);
  if (!want) return undefined;
  return done && done.hash === want ? done.note : undefined;
}

function useItemHash(source: SheetItem | null | undefined): string | null | undefined {
  return useMemo(() => (source ? sheetItemHash(source) : source === null ? null : undefined), [source]);
}

/* ──────────────────────────────────────────────────────────────────────────── live pad ── */

/** Everything `useLivePadSheet` decides from. */
export interface LivePadInput {
  /** The socket has a room state (a `hello` arrived). */
  hasState: boolean;
  status: LiveSolutionApi['status'];
  /** A room state from elsewhere is read while the socket has none (the teacher's workspace). */
  fromFallback: boolean;
  /** The slot's sheet as received, read through `sanitizeSheetNote`. */
  roomSheet: SheetNote | null;
  /** Something was received for the slot's sheet but it is not a note this build can read. */
  unreadable: boolean;
  sheetState: SheetState;
  refusal: SheetRefusal | null;
  /** Hash of `source`: undefined while it is not loaded, null when the slot has no item. */
  sourceHash: string | null | undefined;
  /** The measured draft of `source` (see useDraft). */
  draft: SheetNote | null | undefined;
}

/**
 * The table of contract 6.2:
 *   loading    nothing known yet (before the first hello, or the teacher's workspace says the note is open and
 *              the socket has not answered): placeholder, no ink;
 *   preparing  the note is open and this client lays its item out and proposes it: the draft (null until it is
 *              measured), no ink until the room answers;
 *   sheet      the room's sheet: ink while the socket has state and the receipt is not closed;
 *   blank      today's pad: the note took ink without a sheet, the item cannot have one, or the room refused;
 *   reload     the room's sheet is of a version this build cannot draw: the refresh line, no pad.
 * A connection that ended before anything was known (closed, disabled) shows today's pad without ink.
 */
export function resolveLivePadPaper(input: LivePadInput): PadPaper {
  const { hasState, status, fromFallback, roomSheet, unreadable, sheetState, refusal, sourceHash, draft } = input;
  const ended = status === 'closed' || status === 'disabled';
  const writable = hasState && status !== 'closed';
  if (roomSheet || unreadable) {
    if (!roomSheet || !drawable(roomSheet)) return RELOAD;
    const changed = typeof sourceHash === 'string' && sourceHash !== roomSheet.hash;
    return { mode: 'sheet', sheet: roomSheet, canWrite: writable, changed };
  }
  if (!hasState && !fromFallback) return ended ? BLANK_LOCKED : LOADING;
  // The room holds a sheet that did not reach this client readable: never write on it as blank paper.
  if (sheetState === 'sheet') return RELOAD;
  if (sheetState === 'unknown') return ended ? BLANK_LOCKED : LOADING;
  // Blank paper never takes a sheet later, so ink may be written as today, also before the socket's first hello
  // (the teacher's workspace already said so; the ops wait in the queue).
  if (sheetState === 'blank' || refusal) return writable || (fromFallback && !ended) ? BLANK_WRITABLE : BLANK_LOCKED;
  // Open: only this client's socket may propose, and only once its item is laid out.
  if (!hasState) return ended ? BLANK_LOCKED : LOADING;
  if (status === 'closed') return BLANK_LOCKED;
  if (sourceHash === null || draft === null) return BLANK_WRITABLE;
  return { mode: 'preparing', sheet: draft ?? null, canWrite: false, changed: false };
}

function fallbackSheetState(state: LiveRoomState, item: LiveItemKey): SheetState {
  if (state.sheets?.[item]) return 'sheet';
  return Array.isArray(state.sheetOpen) && state.sheetOpen.includes(item) ? 'open' : 'blank';
}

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
  const fallback = opts?.fallbackState ?? null;
  const hasState = Boolean(live.state);
  const raw: unknown = hasState ? live.sheetOf(item) : fallback?.sheets?.[item] ?? null;
  const roomSheet = readNote(raw);
  const unreadable = Boolean(raw) && roomSheet === null;
  const sheetState: SheetState = hasState ? live.sheetStateOf(item) : fallback ? fallbackSheetState(fallback, item) : 'unknown';
  const refusal = hasState ? live.sheetRefusalOf(item) : null;
  const sourceHash = useItemHash(source);

  // This client lays its own item out only for an open note it can still propose to.
  const proposing = hasState && !raw && sheetState === 'open' && !refusal && live.status !== 'closed';
  const draft = useDraft(proposing ? source : null, proposing && typeof sourceHash === 'string' ? sourceHash : null);

  // Propose once the draft is measured; the client sends it again after a reconnect and retries 'unavailable'.
  const proposeRef = useRef(live.proposeSheet);
  proposeRef.current = live.proposeSheet;
  const connected = live.status === 'live' || live.status === 'fallback';
  useEffect(() => {
    if (!proposing || !draft) return;
    proposeRef.current(item, { v: draft.v, hash: draft.hash, layout: draft.layout });
  }, [proposing, draft, item, connected]);

  return useMemo(
    () =>
      resolveLivePadPaper({
        hasState,
        status: live.status,
        fromFallback: Boolean(fallback),
        roomSheet,
        unreadable,
        sheetState,
        refusal,
        sourceHash,
        draft: proposing ? draft : undefined,
      }),
    [hasState, live.status, fallback, roomSheet, unreadable, sheetState, refusal, sourceHash, proposing, draft],
  );
}

/* ──────────────────────────────────────────────────────────────────────── practice pad ── */

export interface PracticePaper extends PadPaper {
  /** Pages to give the pad; undefined on a blank pad (one page and no 「종이 추가」, as today). */
  pages: number | undefined;
  /** What to store for the pad's onChange: freezes the draft with the first stroke, drops the record when emptied. */
  commit: (next: VariantStroke[]) => Partial<VariantAttemptState>;
  addPage: () => Partial<VariantAttemptState>;
  /** 「새 종이로 바꾸기」. */
  reset: () => Partial<VariantAttemptState>;
}

/** Everything `usePracticeSheet` decides from. */
export interface PracticeInput {
  /** Hash of the item being practised; null when there is none. */
  sourceHash: string | null;
  /** `attempt.sheet` read through `sanitizeSheetNote`; null when there is none (or it is not a note). */
  frozen: SheetNote | null;
  /** `attempt.strokes` holds ink. */
  hasInk: boolean;
  /** `attempt.pages`. */
  pages: unknown;
  /** The measured draft of the item (see useDraft). */
  draft: SheetNote | null | undefined;
}

const keepStrokes = (next: VariantStroke[]): Partial<VariantAttemptState> => ({ strokes: next });
const nothing = (): Partial<VariantAttemptState> => ({});
const newPaper = (): Partial<VariantAttemptState> => ({ strokes: [], sheet: undefined, pages: undefined });

/** Stored pages as a page count, or undefined when there are none. */
function storedPages(pages: unknown): number | undefined {
  return typeof pages === 'number' && Number.isFinite(pages) && pages >= 1 ? Math.min(SHEET_V1.maxPages, Math.round(pages)) : undefined;
}

/**
 * Contract 4.5:
 *   a record (`attempt.sheet`)  the pad is that frozen sheet; emptied, the record is dropped and it is a draft again;
 *   ink without a record        blank paper exactly as today, no pages, item card above;
 *   no record, no ink           a draft of the current item: shown once measured (preparing until then) and
 *                               writable; the first stroke stores `{ strokes, sheet: draft, pages }` in one update.
 * An item that cannot have a sheet (none, too tall) gives blank paper; a record of a version this build cannot draw
 * gives the refresh line.
 */
export function resolvePracticePaper(input: PracticeInput): PracticePaper {
  const { sourceHash, frozen, hasInk, pages, draft } = input;
  const stored = storedPages(pages);
  if (frozen) {
    if (!drawable(frozen)) return { ...RELOAD, pages: undefined, commit: keepStrokes, addPage: nothing, reset: newPaper };
    const start = sheetStartPagesForVersion(frozen.layout, frozen.v);
    const count = Math.min(SHEET_V1.maxPages, Math.max(stored ?? start, start));
    return {
      mode: 'sheet',
      sheet: frozen,
      canWrite: true,
      changed: sourceHash !== null && sourceHash !== frozen.hash,
      pages: count,
      commit: (next) => (next.length ? { strokes: next } : { strokes: next, sheet: undefined, pages: undefined }),
      addPage: () => ({ pages: Math.min(SHEET_V1.maxPages, count + 1) }),
      reset: newPaper,
    };
  }
  if (hasInk || sourceHash === null || draft === null) {
    return { ...BLANK_WRITABLE, pages: undefined, commit: keepStrokes, addPage: nothing, reset: newPaper };
  }
  if (draft === undefined) {
    return { mode: 'preparing', sheet: null, canWrite: false, changed: false, pages: stored, commit: keepStrokes, addPage: nothing, reset: newPaper };
  }
  const start = sheetStartPagesForVersion(draft.layout, draft.v);
  const count = Math.min(SHEET_V1.maxPages, Math.max(stored ?? start, start));
  return {
    mode: 'sheet',
    sheet: draft,
    canWrite: true,
    changed: false,
    pages: count,
    commit: (next) => (next.length ? { strokes: next, sheet: draft, pages: count } : { strokes: next }),
    addPage: () => ({ pages: Math.min(SHEET_V1.maxPages, count + 1) }),
    reset: newPaper,
  };
}

export function usePracticeSheet(
  source: SheetItem | null,
  attempt: Pick<VariantAttemptState, 'strokes' | 'sheet' | 'pages'>,
): PracticePaper {
  const frozen = readNote(attempt?.sheet);
  const hasInk = Array.isArray(attempt?.strokes) && attempt.strokes.length > 0;
  const sourceHash = useItemHash(source ?? null) ?? null;
  const wantsDraft = !frozen && !hasInk;
  const draft = useDraft(wantsDraft ? source : null, wantsDraft ? sourceHash : null);
  const pages = attempt?.pages;
  return useMemo(
    () => resolvePracticePaper({ sourceHash, frozen, hasInk, pages, draft: wantsDraft ? draft : undefined }),
    [sourceHash, frozen, hasInk, pages, wantsDraft, draft],
  );
}
