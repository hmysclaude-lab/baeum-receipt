import { SHEET_VERSIONS, type SheetNote, type SheetProposal, type SheetRefusal } from '../sheet/types.ts';
import { sanitizeSheetNoteAny } from '../sheet/v2.ts';
import { isLiveItemKey, type LiveItemKey, type LiveRoomState } from './protocol.ts';

/**
 * The client's side of the sheet (contract 4.2–4.4, 4.7): what the room said about each slot's paper, and the
 * proposals this client sent. Pure and DOM-free, so the rules are tested without a browser; the React binding is
 * `useLiveSolution`.
 */

export type LiveSheetState = 'unknown' | 'open' | 'sheet' | 'blank';

/** 'unavailable' is asked again this often and this many times before the client gives up (4.2-4). */
export const SHEET_RETRY_MS = 2_000;
export const SHEET_RETRIES = 3;

/**
 * Kept in place of a note the room sent but this build cannot read: version 0 is never drawable, so the screen
 * asks for a refresh (4.6) and no ink is sent on it, instead of showing blank paper the room refuses ink on.
 */
function unreadable(raw: unknown): SheetNote {
  const hash = raw && typeof raw === 'object' && typeof (raw as { hash?: unknown }).hash === 'string' ? (raw as { hash: string }).hash : '';
  return { v: 0, hash: hash.slice(0, 64), item: { heading: '', stem: '' }, layout: { h: 0, runs: [] } };
}

function sameNote(a: SheetNote, b: SheetNote): boolean {
  return a.v === b.v && a.hash === b.hash && JSON.stringify(a.layout) === JSON.stringify(b.layout);
}

/**
 * One note as the room sent it, sanitized (`sanitizeSheetNote`). The previous object is kept when nothing changed,
 * so a screen that draws it does not redraw on every `hello` (the HTTP fallback sends one every 3 s).
 */
export function readRoomSheet(raw: unknown, prev?: SheetNote | null): SheetNote {
  const note = sanitizeSheetNoteAny(raw) ?? unreadable(raw);
  return prev && sameNote(prev, note) ? prev : note;
}

/**
 * A room state as received (`hello`, the teacher's workspace), with its sheets sanitized and `sheetOpen` reduced
 * to known slots. Absent or empty `sheets` / `sheetOpen` are left out, as the room leaves them out.
 */
export function readRoomState(raw: LiveRoomState, prev?: LiveRoomState | null): LiveRoomState {
  const { sheets: rawSheets, sheetOpen: rawOpen, ...rest } = raw;
  const out: LiveRoomState = { ...rest, items: rest.items ?? {}, revealAnswers: Boolean(rest.revealAnswers) };
  if (rawSheets && typeof rawSheets === 'object') {
    const sheets: NonNullable<LiveRoomState['sheets']> = {};
    for (const [slot, value] of Object.entries(rawSheets)) {
      if (isLiveItemKey(slot) && value) sheets[slot] = readRoomSheet(value, prev?.sheets?.[slot]);
    }
    if (Object.keys(sheets).length) out.sheets = sheets;
  }
  if (Array.isArray(rawOpen)) {
    const open = [...new Set(rawOpen.filter(isLiveItemKey))].filter((slot) => !out.sheets?.[slot]);
    if (open.length) out.sheetOpen = open;
  }
  return out;
}

/** The room state after a `sheet` message: a sheet for the slot, or (`closed`) the slot shut for ever. */
export function applySheetMessage(
  state: LiveRoomState,
  msg: { item: LiveItemKey; sheet: unknown; reason?: SheetRefusal },
): LiveRoomState {
  if (msg.sheet) {
    const sheet = readRoomSheet(msg.sheet, state.sheets?.[msg.item]);
    // The same sheet again (a repeated answer): the state, and every object in it, stay as they are.
    if (state.sheets?.[msg.item] === sheet && !state.sheetOpen?.includes(msg.item)) return state;
    const open = (state.sheetOpen ?? []).filter((slot) => slot !== msg.item);
    const { sheetOpen: _open, ...rest } = state;
    return { ...rest, sheets: { ...state.sheets, [msg.item]: sheet }, ...(open.length ? { sheetOpen: open } : {}) };
  }
  // 'mismatch', 'version', 'unavailable' answer one client's proposal; the note itself may still take a sheet.
  if (msg.reason !== 'closed' || !state.sheetOpen?.includes(msg.item)) return state;
  const open = state.sheetOpen.filter((slot) => slot !== msg.item);
  const { sheetOpen: _open, ...rest } = state;
  return open.length ? { ...rest, sheetOpen: open } : rest;
}

/**
 * What paper a slot has, for `LiveSolutionApi.sheetStateOf`:
 *   'unknown'  no state yet (before the first `hello`);
 *   'sheet'    the room holds a sheet for the slot (`sheetOf`);
 *   'open'     the room would still take a sheet, this client's own proposal was not finally refused, and this
 *              client has not written on the slot (its first ink closes the note);
 *   'blank'    blank paper, as before the sheet.
 */
export function sheetStateFor(
  state: LiveRoomState | null,
  item: LiveItemKey,
  mine: { refused: boolean; wrote: boolean },
): LiveSheetState {
  if (!state) return 'unknown';
  if (state.sheets?.[item]) return 'sheet';
  if (!state.sheetOpen?.includes(item) || mine.refused || mine.wrote) return 'blank';
  return 'open';
}

/**
 * `sv` of an op (4.7): the version of the sheet this client draws on the slot, absent when it draws none. A sheet
 * of a version this build cannot draw is not drawn, so its ops carry no `sv` (and the room refuses them).
 */
export function sheetVersionFor(state: LiveRoomState | null, item: LiveItemKey): number | undefined {
  const v = state?.sheets?.[item]?.v;
  return typeof v === 'number' && SHEET_VERSIONS.includes(v) ? v : undefined;
}

/* ------------------------------------------------------------------ proposals */

export interface SheetProposalIo {
  /** Sends `{ t: 'sheet', … }` now; false when the client is not connected (it goes out after the next hello). */
  send: (item: LiveItemKey, proposal: SheetProposal) => boolean;
  /** The connection epoch (bumped on every socket open): a proposal is sent once per connection. */
  epoch: () => number;
  /** Runs `fn` after `ms`; returns a cancel function. */
  later: (fn: () => void, ms: number) => () => void;
  /** Something a screen reads changed (a refusal). */
  changed: () => void;
}

interface Outstanding {
  proposal: SheetProposal;
  key: string;
  /** Connection epoch it went out on; -1 = not sent yet. */
  sentEpoch: number;
  retries: number;
  cancelRetry: (() => void) | null;
}

const proposalKey = (p: SheetProposal) => `${p.v}:${p.hash}:${JSON.stringify(p.layout)}`;

/**
 * This client's proposals, one per slot, until the room answers (4.2-2 to 4.2-4). A sheet in a `hello` or a
 * `sheet` message settles a proposal; `unavailable` is asked again `SHEET_RETRIES` times `SHEET_RETRY_MS` apart;
 * after that, and for `mismatch`, `version` and `closed`, the client stops proposing for that slot for as long as
 * this object lives (one room connection of one page).
 */
export class SheetProposals {
  private readonly open = new Map<LiveItemKey, Outstanding>();
  private readonly refused = new Map<LiveItemKey, SheetRefusal>();

  constructor(private readonly io: SheetProposalIo) {}

  /** The room's final refusal of my proposal for this slot; null while there is none or while retrying. */
  refusalOf(item: LiveItemKey): SheetRefusal | null {
    return this.refused.get(item) ?? null;
  }

  /** A proposal of mine for this slot is waiting for the room's answer. */
  waiting(item: LiveItemKey): boolean {
    return this.open.has(item);
  }

  /**
   * Proposes a sheet for a slot. Ignored when the slot is not open in `state`, after a final refusal, and when
   * the same proposal is already waiting; a different one replaces it.
   */
  propose(state: LiveRoomState | null, item: LiveItemKey, proposal: SheetProposal): void {
    if (!state || state.sheets?.[item] || !state.sheetOpen?.includes(item) || this.refused.has(item)) return;
    const key = proposalKey(proposal);
    const current = this.open.get(item);
    if (current?.key === key) return;
    current?.cancelRetry?.();
    const entry: Outstanding = { proposal, key, sentEpoch: -1, retries: 0, cancelRetry: null };
    this.open.set(item, entry);
    this.trySend(item, entry);
  }

  /** After a `hello`: what the room settled meanwhile is settled here; the rest goes out again on a new connection. */
  hello(state: LiveRoomState): void {
    for (const [item, entry] of [...this.open]) {
      if (state.sheets?.[item]) this.settle(item);
      else if (!state.sheetOpen?.includes(item)) this.refuse(item, 'closed');
      else if (entry.sentEpoch !== this.io.epoch() && !entry.cancelRetry) this.trySend(item, entry);
    }
  }

  /** Sends what has not gone out on this connection yet (the HTTP fallback starting). */
  flush(): void {
    for (const [item, entry] of this.open) {
      if (entry.sentEpoch !== this.io.epoch() && !entry.cancelRetry) this.trySend(item, entry);
    }
  }

  /** A `sheet` message from the room. */
  answer(item: LiveItemKey, sheet: unknown, reason?: SheetRefusal): void {
    if (sheet) {
      this.settle(item);
      return;
    }
    const entry = this.open.get(item);
    // Not an answer to a proposal of mine (the room tells every viewer when a note closes): nothing to settle.
    if (!entry) return;
    if (reason === 'unavailable' && entry.retries < SHEET_RETRIES) {
      entry.retries += 1;
      entry.cancelRetry?.();
      entry.cancelRetry = this.io.later(() => {
        entry.cancelRetry = null;
        if (this.open.get(item) === entry) this.trySend(item, entry);
      }, SHEET_RETRY_MS);
      return;
    }
    this.refuse(item, reason === 'mismatch' || reason === 'version' || reason === 'unavailable' ? reason : 'closed');
  }

  /** Forgets everything (a new room connection, or the page leaving). */
  reset(): void {
    for (const entry of this.open.values()) entry.cancelRetry?.();
    this.open.clear();
    this.refused.clear();
  }

  private trySend(item: LiveItemKey, entry: Outstanding): void {
    if (this.io.send(item, entry.proposal)) entry.sentEpoch = this.io.epoch();
  }

  private settle(item: LiveItemKey): void {
    const entry = this.open.get(item);
    entry?.cancelRetry?.();
    this.open.delete(item);
    if (this.refused.delete(item) || entry) this.io.changed();
  }

  private refuse(item: LiveItemKey, reason: SheetRefusal): void {
    this.open.get(item)?.cancelRetry?.();
    this.open.delete(item);
    this.refused.set(item, reason);
    this.io.changed();
  }
}
