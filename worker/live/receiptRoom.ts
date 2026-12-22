import type { WorkerEnv } from '../env.ts';
import { hasSupabaseConfig, sbAdminFetch } from '../auth.ts';
import {
  LIVE_MAX_LOG_ENTRIES,
  LIVE_MAX_MESSAGE_BYTES,
  LIVE_MAX_STROKES_PER_ITEM,
  emptyItemState,
  chunkByJsonSize,
  isLiveItemKey,
  parseClientMsg,
  refusedMsgId,
  type ClientMsg,
  type LiveItemKey,
  type LiveItemState,
  type LiveLogEntry,
  type LiveOp,
  type LivePresence,
  type LiveRole,
  type LiveRoomMeta,
  type LiveRoomState,
  type LiveStroke,
  type ServerMsg,
} from '../../src/lib/live/protocol.ts';
import { applyLiveOp, gradeStudentAnswer, itemViewForRole } from '../../src/lib/live/reducer.ts';
import { sanitizeAnswer, sheetProposalWellFormed } from '../../src/lib/live/protocol.ts';
import { SHEET_MAX_H, SHEET_VERSIONS, sheetVersionForItem, type SheetItem, type SheetNote, type SheetRefusal } from '../../src/lib/sheet/types.ts';
import {
  layoutFitsItemForVersion,
  sanitizeSheetNoteAny,
  sheetHeightForVersion,
  sheetStartPagesForVersion,
} from '../../src/lib/sheet/v2.ts';
import { sheetItemHash } from '../../src/lib/sheet/item.ts';
import type { VariantStroke } from '../../src/types/domain.ts';
import { exchangeable, parseExStrokes, planInkMerge, toExStroke } from '../ati/inkMerge.ts';
import { loadActiveCaseMetas } from '../routes/live.ts';
import { loadSheetItemForReceipt, saveCaseVariant } from '../routes/receipts.ts';

/**
 * ReceiptRoom — one Durable Object per student case (`case:<caseId>`) or, for receipts without case notes,
 * per receipt (`<receiptId>`). It holds **notes** (one solution pad per problem) and the **receipts** that show
 * them: each receipt maps its pad slots (`problem`, `reconstructed`) to note keys, so the S·E·F receipts of one
 * student share the core-problem note and every reconstructed problem has its own (decided 2026-12-10).
 *
 * Only the Worker talks to it. Every request carries `x-live-meta` (the receipt the Worker just authorised) and,
 * for sockets, `x-live-role`. Browsers keep speaking in slots; the room translates slot ↔ note per socket.
 *
 * Storage (SQLite-backed KV):
 *   r:<receiptId>              ReceiptRef (active receipts only)
 *   i:<note>                   note fields except strokes
 *   s:<note>:<strokeId>        one stroke each
 *   sh:<note>                  the sheet printed on the note's paper (SheetNote), written once, never replaced
 *   ln:<note>                  log length;  l:<note>:<chunk6>  up to 200 entries or 512 K characters (op.item = note key)
 *   lc:<note>                  number of the log's last chunk (absent in older rooms: every chunk but the last has 200)
 *   ea:<note>                  ids of the student's strokes a teacher erased (whose they are when the teacher undoes it)
 *   ck                         when the DB was last asked whether the receipts are still shared
 *   ms:<receiptId>             { since, last, checks } while the DB has no row for a receipt (nothing is deleted yet)
 *   gc                         caseId whose note cleanup waits for a DB read that failed (retried by alarm)
 *   gs                         since when, if that cleanup follows an expiry and not a deletion somebody asked for
 *   x:<note>                   ATIMATH exchange state { seq, known: strokeId → hash } (worker/ati/inkMerge.ts)
 *   xe:<note>                  last ATIMATH submission event ids (idempotency)
 *   sc:<note>                  last submission numbers of the student's own screen (idempotency)
 * Retention: a note lives while any active receipt maps it; when the last one is revoked or expires the note is
 * deleted (its sheet with it), and an empty room deletes everything. The Worker says when a receipt stops being
 * shared; the room also asks the DB itself, a minute after a change and once a day (`dropUnshared`), because a case
 * can be deleted in the DB without the Worker. Only a row that says "not shared" ends a receipt at once. A row that is
 * not there may be a restored backup or a wrong key, for every room at the same time: the room closes the receipt's
 * sockets, so the Worker has to authorise them again, and deletes only when the row stayed away for a week of daily
 * checks (or the receipt expired). Case receipts register at issuance; before
 * deleting a note a case room re-reads the case's active receipts from the DB (and keeps everything if it cannot). Supabase
 * `receipt_solutions` keeps one summary row per (receipt, slot) for the teacher inbox and recovery (no sheet:
 * a note rebuilt from it comes back as ink on blank paper).
 *
 * The sheet (docs: .unlazy/baeum-sheet-20261211/design/SHEET-CONTRACT.md §4): a note is *open* for a sheet while it
 * has no sheet, no stroke and an empty replay log. A client that sees its slot in `sheetOpen` proposes a layout of
 * the receipt's item; the room prints its own copy of that item, read from the receipt, and decides once
 * (`proposeSheet`). Ops on a note with a sheet must carry its version (`sv`); the first op on an open note without
 * one closes it for ever. ATIMATH's page starts under the printed item (`externalInk`).
 */

interface SocketTag {
  role: LiveRole;
  clientId: string;
  receiptId: string;
}

type ReceiptRef = LiveRoomMeta;

/**
 * What ATIMATH last had for one note, and the last push we accepted (docs/integration/ATI-BAEUM-LINK-v1.md).
 * It describes one ATIMATH run, so it carries the run it was learned from (`link`: link id and run id as the
 * Worker names them): see `externalInk`.
 */
interface ExtInkState {
  link?: string;
  seq: number;
  known: Record<string, string>;
}

const EXT_EVENT_RE = /^[A-Za-z0-9:_-]{1,128}$/;
const EXT_EVENTS_KEPT = 50;
const EXT_SENDER = 'atimath';
const SUBMIT_CIDS_KEPT = 50;

const round1 = (n: number) => Math.round(n * 10) / 10;

/** A stroke moved down by `dy` paper units (up when negative), its points rounded to 0.1 again. */
function shiftStroke<T extends VariantStroke>(s: T, dy: number): T {
  return { ...s, points: s.points.map((p) => ({ x: p.x, y: round1(p.y + dy) })) };
}

const LOG_CHUNK = 200;
/** A chunk is one stored value and is written again with every entry: far below the 8 MB a value may have. */
const LOG_CHUNK_CHARS = 512 * 1024;
/** Keys per storage call. */
const STORAGE_KEYS = 128;
const FLUSH_DEBOUNCE_MS = 5_000;
const FLUSH_MAX_DELAY_MS = 30_000;
const GC_RETRY_MS = 5 * 60_000;
const SHARE_CHECK_MS = 60_000;
const SHARE_CHECK_IDLE_MS = 24 * 60 * 60_000;
/** A receipt whose row is not in the DB: how long, and seen in how many separate checks, before its ink is deleted. */
const MISSING_MS = 7 * 24 * 60 * 60_000;
const MISSING_CHECKS = 4;
const MISSING_CHECK_GAP_MS = 12 * 60 * 60_000;
/** Not one of the codes that end a session (4401, 4403, 4410): the client connects again through the Worker. */
const CLOSE_RECHECK = 4409;
// A paste of a few hundred strokes arrives as one op each; allow that burst, then ~60 msgs/s sustained.
const RATE_PER_SEC = 60;
const RATE_BURST = 600;

/** The DB copy of a receipt this room does not have could not be read: that is not the same as "there is none". */
class CopyUnread extends Error {}

type ItemFields = Omit<LiveItemState, 'strokes'>;
type MissingRow = { since: number; last: number; checks: number };

const chunkKey = (note: string, n: number) => `l:${note}:${String(n).padStart(6, '0')}`;

/** One entry, or several when it moves more ink than a chunk may hold (the replay plays them at the same moment). */
function splitLogEntry(entry: LiveLogEntry): LiveLogEntry[] {
  const op = entry.op;
  if (op.kind !== 'update') return [entry];
  const parts = chunkByJsonSize(op.strokes, LOG_CHUNK_CHARS / 2);
  return parts.length > 1 ? parts.map((strokes) => ({ ...entry, op: { ...op, strokes } })) : [entry];
}

/** The answer to a message the room cannot read; with its number, when it has one, so the sender stops waiting. */
function refusal(raw: string): ServerMsg {
  const cid = refusedMsgId(raw);
  if (!cid) return { t: 'error', reason: 'bad_message' };
  return { t: 'reject', cid, reason: raw.length > LIVE_MAX_MESSAGE_BYTES ? 'too_big' : 'bad_message' };
}

function newClientId(role: LiveRole): string {
  return `${role[0]}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Slot → note of a receipt (identity when the receipt has no case notes). */
function noteOf(ref: ReceiptRef, slot: LiveItemKey): string {
  return ref.notes?.[slot] ?? slot;
}

function slotOf(ref: ReceiptRef, note: string): LiveItemKey | null {
  for (const slot of ref.items) if (noteOf(ref, slot) === note) return slot;
  return null;
}

export class ReceiptRoom {
  // Only new R receipt writes wait for each other. Student operations and retention keep their normal paths.
  private lastVariantIssue: Promise<void> = Promise.resolve();
  private loaded = false;
  private receipts = new Map<string, ReceiptRef>();
  private notes: Record<string, LiveItemState> = {};
  /** note → its sheet (`sh:<note>`). A note without an entry is blank paper. */
  private sheets: Record<string, SheetNote> = {};
  private logCount: Record<string, number> = {};
  private logTail: Record<string, LiveLogEntry[]> = {};
  /** Number and size (JSON characters) of the chunk `logTail` holds. */
  private logChunk: Record<string, number> = {};
  private logSize: Record<string, number> = {};
  private dirty = new Set<string>();
  /** Bumped on every markDirty: a flush only clears notes that did not change while it was writing. */
  private dirtyGen = new Map<string, number>();
  private dirtySince = 0;
  private lastChangeAt = 0;
  private flushFailures = 0;
  /** note → the student's strokes a teacher erased, oldest first (`ea:<note>`). */
  private erased: Record<string, string[]> = {};
  private gcCaseId: string | null = null;
  private shareCheckedAt = 0;
  private shareCheckFailedAt = 0;
  private changedSinceShareCheck = false;
  private missing = new Map<string, MissingRow>();
  /** The write of the DB copy that is running or was the last one. */
  private flushing: Promise<unknown> = Promise.resolve();
  /** Counts how often the Worker authorised each receipt, so an answer read before that is not used against it. */
  private authorised = new Map<string, number>();
  private buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: WorkerEnv,
  ) {}

  /* ------------------------------------------------------------ HTTP (from the Worker only) */

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/issue-variant' && request.method === 'POST') {
      // The next lookup starts after the previous INSERT commits or fails, including across concurrent revocation.
      const saved = this.lastVariantIssue.then(() => saveCaseVariant(request, this.env, this.state.storage));
      this.lastVariantIssue = saved.then(() => undefined, () => undefined);
      return saved;
    }
    const metaHeader = request.headers.get('x-live-meta');
    if (!metaHeader) return new Response('missing meta', { status: 400 });
    let meta: LiveRoomMeta;
    try {
      meta = JSON.parse(metaHeader) as LiveRoomMeta;
    } catch {
      return new Response('bad meta', { status: 400 });
    }
    await this.ensureLoaded();
    if (url.pathname === '/purge') {
      const done = await this.dropReceipt(meta.receiptId, 'revoked', meta.caseId);
      return Response.json({ ok: done }, { status: done ? 200 : 503 });
    }
    try {
      await this.upsertReceipt(meta);
    } catch (err) {
      if (!(err instanceof CopyUnread)) throw err;
      // The page asks again by itself; opening on blank paper would write over the copy (META-45).
      return Response.json({ error: 'copy_unread' }, { status: 503 });
    }

    switch (url.pathname) {
      case '/register':
        // Issuance: the receipt joins its case room before anyone opens it (retention counts it from now on).
        return Response.json({ ok: true });
      case '/connect':
        return this.connect(request, meta.receiptId);
      case '/exchange':
        return this.exchange(request, meta.receiptId);
      case '/workspace':
        return Response.json({ state: this.roomState(meta.receiptId, 'teacher'), log: await this.readLog(meta.receiptId) });
      case '/meta':
        // Worker already saved the new flags to Supabase (PATCH /api/receipts/:id); tell that receipt's sockets.
        this.broadcastReveal(meta.receiptId);
        return Response.json({ ok: true });
      case '/ext/ink':
        return this.externalInk(request, meta.receiptId);
      case '/ext/submit':
        return this.externalSubmit(request, meta.receiptId);
      default:
        return new Response('not found', { status: 404 });
    }
  }

  private connect(request: Request, receiptId: string): Response {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    const role = request.headers.get('x-live-role') === 'teacher' ? 'teacher' : 'student';
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    const tag: SocketTag = { role, clientId: newClientId(role), receiptId };
    this.state.acceptWebSocket(server, [role]);
    server.serializeAttachment(tag);
    this.sendHello(server, tag);
    this.broadcastPresence();
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Student HTTP fallback: apply the batch, answer with what the socket would have received (hello first). */
  private async exchange(request: Request, receiptId: string): Promise<Response> {
    const body = (await request.json().catch(() => null)) as { msgs?: unknown } | null;
    const msgs = Array.isArray(body?.msgs) ? body.msgs.slice(0, 200) : [];
    const tag: SocketTag = { role: 'student', clientId: 'http-student', receiptId };
    const replies: ServerMsg[] = [];
    for (const raw of msgs) {
      const text = JSON.stringify(raw) ?? '';
      const msg = parseClientMsg(text);
      if (msg) await this.handle(tag, msg, (m) => replies.push(m));
      else if (refusedMsgId(text)) replies.push(refusal(text));
    }
    const hello: ServerMsg = {
      t: 'hello',
      role: 'student',
      clientId: tag.clientId,
      serverNow: Date.now(),
      state: this.roomState(receiptId, 'student'),
      presence: this.presence(),
      acks: true,
    };
    return Response.json({ replies: [hello, ...replies] });
  }

  /* ------------------------------------------------------------ WebSocket hibernation handlers */

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const tag = ws.deserializeAttachment() as SocketTag | null;
    if (!tag) return;
    await this.ensureLoaded();
    const ref = this.receipts.get(tag.receiptId);
    if (!ref) {
      ws.close(4410, 'expired');
      return;
    }
    const msg = typeof message === 'string' ? parseClientMsg(message) : null;
    if (!msg) {
      this.safeSend(ws, refusal(typeof message === 'string' ? message : ''));
      return;
    }
    if (!this.allow(tag.clientId)) {
      // Refuse with the cid so the sender drops its optimistic edit instead of waiting forever.
      if (msg.t === 'op') {
        const cur = this.notes[noteOf(ref, msg.op.item)] ?? emptyItemState();
        this.safeSend(ws, {
          t: 'reject',
          cid: msg.cid,
          reason: 'rate',
          item: msg.op.item,
          state: itemViewForRole(cur, tag.role, ref.revealAnswers),
        });
      } else if (msg.t === 'sheet') {
        // A proposal must get an answer or its sender waits for ever: "try again" is what it can act on.
        this.safeSend(ws, { t: 'sheet', item: msg.item, sheet: null, reason: 'unavailable' });
      } else if ((msg.t === 'answer' || msg.t === 'submit') && msg.cid) {
        this.safeSend(ws, { t: 'reject', cid: msg.cid, reason: 'rate', item: msg.item });
      } else if (msg.t !== 'cursor') {
        this.safeSend(ws, { t: 'error', reason: 'rate' });
      }
      return;
    }
    await this.handle(tag, msg, (m) => this.safeSend(ws, m), ws);
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const tag = ws.deserializeAttachment() as SocketTag | null;
    try {
      ws.close(1000, 'closed');
    } catch {
      // already closed
    }
    if (tag) {
      this.buckets.delete(tag.clientId);
      this.broadcastRaw({ t: 'cursor-hide', from: tag.clientId }, ws);
    }
    this.broadcastPresence(ws);
    await this.scheduleAlarm();
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  /* ------------------------------------------------------------ message handling */

  private async handle(tag: SocketTag, msg: ClientMsg, reply: (m: ServerMsg) => void, origin?: WebSocket): Promise<void> {
    const ref = this.receipts.get(tag.receiptId);
    if (!ref) return;
    const now = Date.now();
    const allowedSlot = (slot: LiveItemKey) => ref.memoEnabled && ref.items.includes(slot);

    switch (msg.t) {
      case 'ping':
        reply({ t: 'pong', serverNow: now });
        return;
      case 'cursor': {
        if (!allowedSlot(msg.item)) return;
        const note = noteOf(ref, msg.item);
        this.forEachSocket((ws, t) => {
          if (ws === origin) return;
          const slot = this.slotFor(t, note);
          if (slot) this.safeSend(ws, { t: 'cursor', from: tag.clientId, by: tag.role, item: slot, x: msg.x, y: msg.y });
        });
        return;
      }
      case 'cursor-hide':
        this.broadcastRaw({ t: 'cursor-hide', from: tag.clientId }, origin);
        return;
      case 'op': {
        const slot = msg.op.item;
        if (!allowedSlot(slot)) {
          reply({ t: 'reject', cid: msg.cid, reason: 'disabled' });
          return;
        }
        const note = noteOf(ref, slot);
        const cur = this.notes[note] ?? emptyItemState();
        const sheet = this.sheets[note];
        if (sheet && msg.sv !== sheet.v) {
          // Ink from a client that does not draw this note's sheet (a tab with old code) would land on the item:
          // refused with the note's state, so the optimistic stroke is dropped, then an error asking for a reload.
          reply({ t: 'reject', cid: msg.cid, reason: 'reload', item: slot, state: itemViewForRole(cur, tag.role, ref.revealAnswers) });
          reply({ t: 'error', reason: 'reload' });
          return;
        }
        const wasOpen = this.isOpen(note);
        // A teacher who undoes an erase sends the stroke as a new one. Only the room's own memory makes it the student's
        // again; an id a student sends never becomes the teacher's.
        const restored = msg.op.kind === 'add' && tag.role === 'teacher' && this.erased[note]?.includes(msg.op.stroke.id);
        const res = applyLiveOp(cur, msg.op, tag.role, now, restored ? 'student' : tag.role);
        if (!res.ok) {
          reply({ t: 'reject', cid: msg.cid, reason: res.reason, item: slot, state: itemViewForRole(cur, tag.role, ref.revealAnswers) });
          return;
        }
        this.notes[note] = res.state;
        const erased = tag.role === 'teacher' ? this.erasedAfter(note, cur, res.op) : null;
        await this.persistOp(note, cur, res.state, { ts: now, by: tag.role, op: { ...res.op, item: note } as LiveOp }, erased ? { [`ea:${note}`]: erased } : {});
        // Every socket showing this note gets the stamped op in its own slot name; the sender clears its cid.
        this.forEachSocket((ws, t) => {
          const s = this.slotFor(t, note);
          if (s) {
            this.safeSend(ws, { t: 'op', ts: now, by: tag.role, from: tag.clientId, cid: msg.cid, op: { ...res.op, item: s } as LiveOp });
          }
        });
        if (!origin) reply({ t: 'op', ts: now, by: tag.role, from: tag.clientId, cid: msg.cid, op: res.op });
        // The first ink of an open note was written on blank paper: the note stays blank for ever (4.2-5).
        if (wasOpen) this.announceClosed(note, origin ? undefined : reply, tag.receiptId);
        return;
      }
      case 'sheet':
        await this.proposeSheet(tag, msg, reply, origin);
        return;
      case 'answer': {
        if (tag.role !== 'student' || !allowedSlot(msg.item)) {
          if (msg.cid) reply({ t: 'reject', cid: msg.cid, reason: 'disabled', item: msg.item });
          return;
        }
        const note = noteOf(ref, msg.item);
        const cur = this.notes[note] ?? emptyItemState();
        await this.updateNote(note, { ...cur, answer: msg.answer, lastStudentAt: now }, tag, reply, !origin);
        if (msg.cid) reply({ t: 'ack', cid: msg.cid, item: msg.item });
        return;
      }
      case 'submit': {
        if (tag.role !== 'student' || !allowedSlot(msg.item)) {
          if (msg.cid) reply({ t: 'reject', cid: msg.cid, reason: 'disabled', item: msg.item });
          return;
        }
        const note = noteOf(ref, msg.item);
        // The student's screen sends a submission again until it hears `ack`: one that is already counted is only
        // acknowledged.
        const seen = msg.cid ? ((await this.state.storage.get<string[]>(`sc:${note}`)) ?? []) : [];
        if (msg.cid && seen.includes(msg.cid)) {
          reply({ t: 'ack', cid: msg.cid, item: msg.item });
          return;
        }
        const cur = this.notes[note] ?? emptyItemState();
        const result = gradeStudentAnswer(ref.answerKey, msg.item, cur.answer);
        await this.updateNote(
          note,
          { ...cur, result, submittedAt: new Date(now).toISOString(), submitCount: cur.submitCount + 1, lastStudentAt: now },
          tag,
          reply,
          !origin,
          msg.cid ? { [`sc:${note}`]: [...seen, msg.cid].slice(-SUBMIT_CIDS_KEPT) } : {},
        );
        if (msg.cid) reply({ t: 'ack', cid: msg.cid, item: msg.item });
        await this.flushNow();
        return;
      }
      case 'verdict': {
        if (tag.role !== 'teacher' || !allowedSlot(msg.item)) return;
        const note = noteOf(ref, msg.item);
        const cur = this.notes[note] ?? emptyItemState();
        await this.updateNote(note, { ...cur, teacherVerdict: msg.verdict }, tag, reply, !origin);
        await this.flushNow();
        return;
      }
      case 'reveal': {
        if (tag.role !== 'teacher') return;
        ref.revealAnswers = msg.value;
        await this.state.storage.put(`r:${ref.receiptId}`, ref);
        await this.saveRevealToSupabase(ref, msg.value);
        this.broadcastReveal(ref.receiptId);
        return;
      }
    }
  }

  /** The student's strokes a teacher has erased from a note, after this op of the teacher; null when nothing changes. */
  private erasedAfter(note: string, before: LiveItemState, op: LiveOp): string[] | null {
    const known = this.erased[note] ?? [];
    let next = known;
    if (op.kind === 'erase') {
      const gone = new Set(op.ids);
      const students = before.strokes.filter((s) => gone.has(s.id) && s.author === 'student').map((s) => s.id);
      if (students.length) next = [...known.filter((id) => !gone.has(id)), ...students].slice(-LIVE_MAX_STROKES_PER_ITEM);
    } else if (op.kind === 'add' && known.includes(op.stroke.id)) {
      next = known.filter((id) => id !== op.stroke.id);
    }
    if (next === known) return null;
    this.erased[note] = next;
    return next;
  }

  private async updateNote(
    note: string,
    next: LiveItemState,
    tag: SocketTag,
    reply: (m: ServerMsg) => void,
    replyToo: boolean,
    /** Stored in the same write as the note's fields. */
    alongside: Record<string, unknown> = {},
  ): Promise<void> {
    this.notes[note] = next;
    const { strokes: _s, ...fields } = next;
    await this.state.storage.put({ [`i:${note}`]: fields satisfies ItemFields, ...alongside });
    this.markDirty(note);
    this.forEachSocket((ws, t) => {
      const slot = this.slotFor(t, note);
      const r = this.receipts.get(t.receiptId);
      if (slot && r) this.safeSend(ws, { t: 'item', item: slot, state: itemViewForRole(next, t.role, r.revealAnswers) });
    });
    if (replyToo) {
      const ref = this.receipts.get(tag.receiptId);
      const slot = ref ? slotOf(ref, note) : null;
      if (ref && slot) reply({ t: 'item', item: slot, state: itemViewForRole(next, tag.role, ref.revealAnswers) });
    }
    await this.scheduleAlarm();
  }

  /* ------------------------------------------------------------ the sheet (contract §4.2) */

  /** A note may still take a sheet: no sheet, no stroke, and nothing ever logged (erased ink still closes it). */
  private isOpen(note: string): boolean {
    return !this.sheets[note] && !((this.logCount[note] ?? 0) > 0) && (this.notes[note]?.strokes.length ?? 0) === 0;
  }

  /** How far our paper's page 1 lies above ATIMATH's: the printed item's height (0 without a sheet). */
  private sheetShift(note: string): number {
    const h = this.sheets[note]?.layout?.h;
    return typeof h === 'number' && Number.isFinite(h) && h > 0 ? h : 0;
  }

  /**
   * An open note took ink without a sheet: every socket that shows it hears that it stays blank paper. `reply`
   * (the HTTP fallback, which has no socket) gets it too, in the slot name of `receiptId`.
   */
  private announceClosed(note: string, reply?: (m: ServerMsg) => void, receiptId?: string): void {
    this.forEachSocket((ws, t) => {
      const slot = this.slotFor(t, note);
      if (slot) this.safeSend(ws, { t: 'sheet', item: slot, sheet: null, reason: 'closed' });
    });
    const ref = reply && receiptId ? this.receipts.get(receiptId) : undefined;
    const slot = ref && ref.memoEnabled ? slotOf(ref, note) : null;
    if (reply && slot) reply({ t: 'sheet', item: slot, sheet: null, reason: 'closed' });
  }

  /**
   * A client proposes a sheet for one of its slots (4.2-3). The only path that stores a sheet: the note must be a
   * pad of the proposer's receipt with no sheet, no stroke and an empty log, checked again after the one await
   * (the read of the receipt). What is printed is the room's own copy of the receipt's item from the whitelisted
   * snapshot; the client supplies only numbers, which must fit that item exactly.
   */
  private async proposeSheet(
    tag: SocketTag,
    msg: Extract<ClientMsg, { t: 'sheet' }>,
    reply: (m: ServerMsg) => void,
    origin?: WebSocket,
  ): Promise<void> {
    const slot = msg.item;
    const refuse = (reason: SheetRefusal) => reply({ t: 'sheet', item: slot, sheet: null, reason });
    /** The proposer's note, while its receipt still shows the slot as a pad. */
    const noteNow = (): string | null => {
      const ref = this.receipts.get(tag.receiptId);
      return ref && ref.memoEnabled && ref.items.includes(slot) ? noteOf(ref, slot) : null;
    };

    // A slot that is not a pad of this receipt says nothing about any note (not even one it would map to).
    const note = noteNow();
    if (!note) return refuse('closed');
    const decided = this.sheets[note];
    if (decided) return reply({ t: 'sheet', item: slot, sheet: decided });
    if (!this.isOpen(note)) return refuse('closed');
    if (!SHEET_VERSIONS.includes(msg.v)) return refuse('version');
    // Numbers that cannot be a sheet of any item need no read of the receipt.
    if (!sheetProposalWellFormed(msg)) return refuse('mismatch');

    let item: SheetItem | null;
    try {
      item = await loadSheetItemForReceipt(this.env, tag.receiptId, slot);
    } catch (err) {
      console.error('live_sheet_read_failed', err);
      return refuse('unavailable');
    }

    // The read was awaited: ink, another proposal or a revoked receipt may have come in meanwhile. Check again.
    if (noteNow() !== note) return refuse('closed');
    const meanwhile = this.sheets[note];
    if (meanwhile) return reply({ t: 'sheet', item: slot, sheet: meanwhile });
    if (!this.isOpen(note)) return refuse('closed');

    const sheet = item ? this.acceptedSheet(item, msg) : null;
    if (!sheet) return refuse('mismatch');

    // Decided: from here no await comes before the record is in memory, so nothing can slip in between.
    this.sheets[note] = sheet;
    const cur = this.notes[note] ?? emptyItemState();
    const next: LiveItemState = { ...cur, pages: Math.max(cur.pages, sheetStartPagesForVersion(sheet.layout, sheet.v)) };
    this.notes[note] = next;
    const { strokes: _s, ...fields } = next;
    try {
      // One put: the record and the raised pages are stored together or not at all.
      await this.state.storage.put({ [`sh:${note}`]: sheet, [`i:${note}`]: fields satisfies ItemFields });
    } catch (err) {
      console.error('live_sheet_store_failed', err);
      if (this.sheets[note] === sheet) delete this.sheets[note];
      if (this.notes[note] === next) this.notes[note] = cur;
      return refuse('unavailable');
    }
    // Pages first, so a pad that switches to the sheet already has its room under the item.
    this.forEachSocket((ws, t) => {
      const s = this.slotFor(t, note);
      const r = this.receipts.get(t.receiptId);
      if (!s || !r) return;
      this.safeSend(ws, { t: 'item', item: s, state: itemViewForRole(next, t.role, r.revealAnswers) });
      this.safeSend(ws, { t: 'sheet', item: s, sheet });
    });
    if (!origin) {
      const ref = this.receipts.get(tag.receiptId);
      if (ref) reply({ t: 'item', item: slot, state: itemViewForRole(next, tag.role, ref.revealAnswers) });
      reply({ t: 'sheet', item: slot, sheet });
    }
  }

  /**
   * The note to store when a proposal fits the room's own item exactly, else null: the hash of the item, a layout
   * within the bounds of `layoutFitsItem` for that item, `h` equal to `sheetHeight` and at most `SHEET_MAX_H`, and a
   * record every viewer reads back unchanged (`sanitizeSheetNote`).
   */
  private acceptedSheet(item: SheetItem, msg: Extract<ClientMsg, { t: 'sheet' }>): SheetNote | null {
    if (msg.v !== sheetVersionForItem(item)) return null;
    const hash = sheetItemHash(item);
    if (hash !== msg.hash) return null;
    if (!layoutFitsItemForVersion(item, msg.layout, msg.v)) return null;
    if (msg.layout.h > SHEET_MAX_H || sheetHeightForVersion(item, msg.layout, msg.v) !== msg.layout.h) return null;
    return sanitizeSheetNoteAny({ v: msg.v, hash, item, layout: msg.layout });
  }

  /* ------------------------------------------------------------ ATIMATH exchange (from the Worker only) */

  /**
   * ATIMATH sent the whole notes layer of one slide. Merge it into the note (see worker/ati/inkMerge.ts), tell
   * the sockets, and for `open` answer with the merged ink so ATIMATH starts from the same strokes.
   */
  private async externalInk(request: Request, receiptId: string): Promise<Response> {
    const ref = this.receipts.get(receiptId);
    const body = (await request.json().catch(() => null)) as
      | { note?: unknown; link?: unknown; mode?: unknown; seq?: unknown; strokes?: unknown; keepIds?: unknown }
      | null;
    const note = typeof body?.note === 'string' ? body.note : '';
    const linkId = typeof body?.link === 'string' ? body.link : '';
    const slot = ref && ref.memoEnabled ? slotOf(ref, note) : null;
    if (!ref || !slot) return Response.json({ error: 'unknown_note' }, { status: 404 });
    const incoming = parseExStrokes(body?.strokes);
    const seq = typeof body?.seq === 'number' && Number.isSafeInteger(body.seq) && body.seq >= 0 ? body.seq : null;
    if (!incoming || seq === null) return Response.json({ error: 'bad_request' }, { status: 400 });
    const open = body?.mode === 'open';
    const keepIds = new Set(Array.isArray(body?.keepIds) ? body.keepIds.filter((id): id is string => typeof id === 'string').slice(0, 4_000) : []);

    // A note outlives an ATIMATH run: the run may be closed or deleted there, or the link stopped and started
    // again, and the next run is new and empty with its own counter. What the old run held says nothing about
    // the new one, so a push from another run starts over. Without this the new run's first push ("I have
    // nothing") would erase everything the old run had exchanged, and its saves would be refused as older than
    // the old run's counter.
    const stored = await this.state.storage.get<ExtInkState>(`x:${note}`);
    const ext: ExtInkState = stored && (stored.link ?? '') === linkId ? stored : { seq: -1, known: {} };
    if (!open && seq <= ext.seq) return Response.json({ error: 'stale', rev: this.logCount[note] ?? 0 }, { status: 409 });

    const before = this.notes[note] ?? emptyItemState();
    const wasOpen = this.isOpen(note);
    // Our paper prints the item at the top of page 1 and ATIMATH's page starts directly under it (contract 4.8):
    // its ink comes down by the item's height here (after `parseExStrokes` checked it in ATIMATH's own frame), ours
    // goes up by it in the `open` answer, and ink above that line (marks on the item) stays on our side. `dy` never
    // changes for a note and `known` is learned from the shifted strokes, so the three-way merge is unaffected.
    // Without a sheet `dy` is 0 and this is the exchange as it always was.
    const dy = this.sheetShift(note);
    const theirs = dy ? incoming.map((s) => shiftStroke(s, dy)) : incoming;
    const plan = planInkMerge({ current: before.strokes, known: ext.known, incoming: theirs, keepIds });
    const now = Date.now();
    let state = before;
    let lastStudentTs = 0;
    const entries: LiveLogEntry[] = [];
    const apply = (op: LiveOp, role: LiveRole, ts: number): void => {
      const res = applyLiveOp(state, op, role, ts);
      if (!res.ok) return; // over a room limit: leave this stroke out, the rest still applies
      state = res.state;
      if (role === 'student') lastStudentTs = Math.max(lastStudentTs, ts);
      entries.push({ ts, by: role, op: { ...res.op, item: note } as LiveOp });
    };

    // A stroke is changed in the name of whoever owns it, so the room's own permission rules still hold.
    const authors = new Map(before.strokes.map((s) => [s.id, s.author] as const));
    const ownerOf = (id: string): LiveRole => (authors.get(id) === 'teacher' ? 'teacher' : 'student');
    for (const role of ['student', 'teacher'] as const) {
      const ids = plan.erases.filter((id) => ownerOf(id) === role);
      if (ids.length) apply({ kind: 'erase', item: slot, ids }, role, now);
      const changed = plan.updates.filter((s) => ownerOf(s.id) === role);
      if (changed.length) apply({ kind: 'update', item: slot, strokes: changed as LiveStroke[] }, role, now);
    }
    // Adds keep their real pen times when ATIMATH sent them (replay order); otherwise they land just before now.
    let spread = now - plan.adds.length;
    for (const s of plan.adds) {
      spread += 1;
      const timed = s.t0 !== undefined && s.t1 !== undefined && s.t1 <= now && s.t1 > now - 30 * 86_400_000;
      const t1 = timed ? (s.t1 as number) : spread;
      const t0 = timed ? (s.t0 as number) : t1;
      apply({ kind: 'add', item: slot, stroke: { ...s, t0, t1 } }, s.author, t1);
    }
    if (entries.length) {
      const lastStudentAt = lastStudentTs ? Math.max(before.lastStudentAt ?? 0, lastStudentTs) : before.lastStudentAt;
      state = { ...state, lastStudentAt };
    }

    // `known` comes from what ATIMATH sent, even for `open`: our answer may never arrive there (3 s limit), and
    // a stroke ATIMATH never received must not look erased on its next push. ATIMATH confirms with a `save`.
    await this.persistExternal(note, before, state, entries, { link: linkId, seq: Math.max(ext.seq, seq), known: plan.known });
    for (const entry of entries) {
      this.forEachSocket((ws, t) => {
        const s = this.slotFor(t, note);
        if (s) this.safeSend(ws, { t: 'op', ts: entry.ts, by: entry.by, from: EXT_SENDER, op: { ...entry.op, item: s } as LiveOp });
      });
    }
    // ATIMATH ink that reaches an open note first was written on blank paper: the note stays blank (4.2-5).
    if (wasOpen && entries.length) this.announceClosed(note);
    const ours = dy ? state.strokes.map((s) => shiftStroke(s, -dy)) : state.strokes;
    return Response.json({
      rev: this.logCount[note] ?? 0,
      pending: plan.pending,
      // Strokes that cannot cross (on the printed item, below page 9, off the paper, ids ATIMATH would refuse)
      // stay here only.
      ...(open ? { strokes: ours.filter(exchangeable).map(toExStroke) } : {}),
    });
  }

  /** One storage round for a whole exchange: strokes, note fields, replay log and the exchange state. */
  private async persistExternal(
    note: string,
    before: LiveItemState,
    after: LiveItemState,
    entries: LiveLogEntry[],
    ext: ExtInkState,
  ): Promise<void> {
    const puts: Record<string, unknown> = { [`x:${note}`]: ext };
    const deletes = new Set<string>();
    if (entries.length) {
      this.notes[note] = after;
      const afterById = new Map(after.strokes.map((s) => [s.id, s] as const));
      for (const s of before.strokes) if (!afterById.has(s.id)) deletes.add(`s:${note}:${s.id}`);
      const beforeById = new Map(before.strokes.map((s) => [s.id, s] as const));
      for (const s of after.strokes) if (beforeById.get(s.id) !== s) puts[`s:${note}:${s.id}`] = s;
      const { strokes: _s, ...fields } = after;
      puts[`i:${note}`] = fields satisfies ItemFields;
    }
    await this.deleteKeys([...deletes]);
    await this.putAll(puts);
    if (entries.length) {
      await this.appendLog(note, entries);
      this.markDirty(note);
      await this.scheduleAlarm();
    }
  }

  /** A slide was submitted in ATIMATH: that is this note's submission (graded here, with our own key). */
  private async externalSubmit(request: Request, receiptId: string): Promise<Response> {
    const ref = this.receipts.get(receiptId);
    const body = (await request.json().catch(() => null)) as
      | { note?: unknown; eventId?: unknown; submittedAt?: unknown; answer?: unknown }
      | null;
    const note = typeof body?.note === 'string' ? body.note : '';
    const slot = ref && ref.memoEnabled ? slotOf(ref, note) : null;
    if (!ref || !slot) return Response.json({ error: 'unknown_note' }, { status: 404 });
    const eventId = typeof body?.eventId === 'string' && EXT_EVENT_RE.test(body.eventId) ? body.eventId : null;
    if (!eventId) return Response.json({ error: 'bad_request' }, { status: 400 });

    const cur = this.notes[note] ?? emptyItemState();
    const seen = (await this.state.storage.get<string[]>(`xe:${note}`)) ?? [];
    if (seen.includes(eventId)) return Response.json({ ok: true, submitCount: cur.submitCount, duplicate: true });

    const now = Date.now();
    const at = typeof body?.submittedAt === 'string' ? Date.parse(body.submittedAt) : Number.NaN;
    const submittedAt = new Date(Number.isFinite(at) && at > now - 30 * 86_400_000 ? Math.min(at, now) : now).toISOString();
    let answer = body?.answer === null || body?.answer === undefined ? null : sanitizeAnswer(body.answer);
    // A math answer arrives as bare LaTeX; our screens render math between dollar signs (grading ignores them).
    if (answer?.text && (body?.answer as { format?: unknown }).format === 'math' && !answer.text.includes('$')) {
      answer = { ...answer, text: '$' + answer.text + '$' };
    }
    const next: LiveItemState = {
      ...cur,
      answer,
      result: gradeStudentAnswer(ref.answerKey, slot, answer),
      submittedAt,
      submitCount: cur.submitCount + 1,
      lastStudentAt: now,
    };
    await this.state.storage.put(`xe:${note}`, [...seen, eventId].slice(-EXT_EVENTS_KEPT));
    await this.updateNote(note, next, { role: 'student', clientId: EXT_SENDER, receiptId }, () => undefined, false);
    await this.flushNow();
    return Response.json({ ok: true, submitCount: next.submitCount });
  }

  /* ------------------------------------------------------------ state, storage, log */

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    await this.migrateReceiptScopedLayout();
    this.receipts.clear();
    const refs = await this.state.storage.list<ReceiptRef>({ prefix: 'r:' });
    for (const [, ref] of refs) this.receipts.set(ref.receiptId, ref);
    const fields = await this.state.storage.list<ItemFields>({ prefix: 'i:' });
    const strokes = await this.state.storage.list<LiveStroke>({ prefix: 's:' });
    const notes: Record<string, LiveItemState> = {};
    for (const [k, f] of fields) notes[k.slice(2)] = { ...emptyItemState(), ...f, strokes: [] };
    for (const [k, s] of strokes) {
      const note = k.slice(2, k.lastIndexOf(':'));
      (notes[note] ??= emptyItemState()).strokes.push(s);
    }
    for (const it of Object.values(notes)) it.strokes.sort((a, b) => a.t0 - b.t0 || (a.id < b.id ? -1 : 1));
    this.notes = notes;
    // Sheets are kept as stored (they were checked when stored); clients sanitize what they draw.
    const sheets: Record<string, SheetNote> = {};
    for (const [k, sheet] of await this.state.storage.list<SheetNote>({ prefix: 'sh:' })) {
      if (sheet && typeof sheet === 'object') sheets[k.slice(3)] = sheet;
    }
    this.sheets = sheets;
    this.erased = {};
    for (const [k, ids] of await this.state.storage.list<string[]>({ prefix: 'ea:' })) if (Array.isArray(ids)) this.erased[k.slice(3)] = ids;
    this.logCount = {};
    this.logTail = {};
    this.logChunk = {};
    this.logSize = {};
    const lastChunks = await this.state.storage.list<number>({ prefix: 'lc:' });
    const counts = await this.state.storage.list<number>({ prefix: 'ln:' });
    for (const [k, n] of counts) {
      const note = k.slice(3);
      this.logCount[note] = n;
      const tail = lastChunks.get(`lc:${note}`) ?? Math.floor(Math.max(0, n - 1) / LOG_CHUNK);
      this.logTail[note] = n ? ((await this.state.storage.get<LiveLogEntry[]>(chunkKey(note, tail))) ?? []) : [];
      this.logChunk[note] = tail;
      this.logSize[note] = this.logTail[note].reduce((size, e) => size + JSON.stringify(e).length, 0);
    }
    this.gcCaseId = (await this.state.storage.get<string>('gc')) ?? null;
    this.shareCheckedAt = (await this.state.storage.get<number>('ck')) ?? 0;
    this.missing.clear();
    for (const [k, row] of await this.state.storage.list<MissingRow>({ prefix: 'ms:' })) this.missing.set(k.slice(3), row);
    this.loaded = true;
  }

  /**
   * Rooms created before case notes (commit 63eafbc) stored one receipt under `meta` and the log under `log:n` +
   * `l:<chunk6>`. Notes kept the slot names, so only the receipt record and the log move to the new layout.
   */
  private async migrateReceiptScopedLayout(): Promise<void> {
    const legacyMeta = await this.state.storage.get<LiveRoomMeta>('meta');
    const legacyCount = await this.state.storage.get<number>('log:n');
    if (!legacyMeta && legacyCount === undefined) return;
    const puts: Record<string, unknown> = {};
    const deletes = ['meta', 'log:n'];
    if (legacyMeta) puts[`r:${legacyMeta.receiptId}`] = legacyMeta;
    if (legacyCount) {
      const oldChunks = await this.state.storage.list<LiveLogEntry[]>({ prefix: 'l:' });
      const byNote: Record<string, LiveLogEntry[]> = {};
      for (const [k, chunk] of oldChunks) {
        if (!/^l:\d{6}$/.test(k)) continue;
        deletes.push(k);
        for (const e of chunk) (byNote[e.op.item] ??= []).push(e);
      }
      for (const [note, entries] of Object.entries(byNote)) {
        for (let i = 0; i < entries.length; i += LOG_CHUNK) puts[chunkKey(note, i / LOG_CHUNK)] = entries.slice(i, i + LOG_CHUNK);
        puts[`ln:${note}`] = entries.length;
      }
    }
    await this.state.storage.delete(deletes);
    if (Object.keys(puts).length) await this.state.storage.put(puts);
  }

  /** Registers/refreshes the receipt the Worker just authorised; seeds its notes from Supabase on a fresh room. */
  private async upsertReceipt(meta: LiveRoomMeta): Promise<void> {
    const ref: ReceiptRef = { ...meta, items: meta.items.filter(isLiveItemKey) };
    const missing = () => ref.items.filter((slot) => {
      const note = noteOf(ref, slot);
      const n = this.notes[note];
      return !(this.logCount[note] || (n && (n.strokes.length || n.submitCount || n.answer)));
    });
    const recovered = !this.receipts.has(ref.receiptId) && hasSupabaseConfig(this.env) && missing().length
      ? await this.loadFromSupabase(ref.receiptId)
      : {};
    // Another page may have opened the receipt, and written on it, while the copy was being read.
    const prev = this.receipts.get(ref.receiptId);
    // Flags come from the Worker's fresh DB read; a live reveal toggle is saved to the DB before it broadcasts.
    this.receipts.set(ref.receiptId, ref);
    this.authorised.set(ref.receiptId, (this.authorised.get(ref.receiptId) ?? 0) + 1);
    await this.foundAgain(ref.receiptId);
    if (!prev || JSON.stringify(prev) !== JSON.stringify(ref)) await this.state.storage.put(`r:${ref.receiptId}`, ref);
    if (!prev) {
      for (const slot of missing()) {
        const item = recovered[slot];
        if (!item) continue;
        const note = noteOf(ref, slot);
        const wasOpen = this.isOpen(note);
        this.notes[note] = item;
        const { strokes, ...fields } = item;
        const puts: Record<string, unknown> = { [`i:${note}`]: fields };
        for (const s of strokes) puts[`s:${note}:${s.id}`] = s;
        await this.putAll(puts);
        // Recovered ink was written on blank paper (the copy keeps no sheet): the note is no longer open.
        if (wasOpen && !this.isOpen(note)) this.announceClosed(note);
      }
    }
    if (!prev) {
      // A receipt joining notes that already hold work gets its own summary rows (teacher inbox, stage tabs).
      for (const slot of ref.items) {
        const note = noteOf(ref, slot);
        const n = this.notes[note];
        if (n && (n.strokes.length || n.submitCount || n.answer)) this.markDirty(note);
      }
    }
    await this.scheduleAlarm();
  }

  private async persistOp(
    note: string,
    before: LiveItemState,
    after: LiveItemState,
    entry: LiveLogEntry,
    alongside: Record<string, unknown> = {},
  ): Promise<void> {
    const puts: Record<string, unknown> = { ...alongside };
    const deletes: string[] = [];
    const op = entry.op;
    if (op.kind === 'add') puts[`s:${note}:${op.stroke.id}`] = after.strokes.find((s) => s.id === op.stroke.id);
    if (op.kind === 'update') for (const s of op.strokes) puts[`s:${note}:${s.id}`] = s;
    if (op.kind === 'erase') for (const id of op.ids) deletes.push(`s:${note}:${id}`);
    if (op.kind === 'page' || before.lastStudentAt !== after.lastStudentAt || before.pages !== after.pages) {
      const { strokes: _s, ...fields } = after;
      puts[`i:${note}`] = fields;
    }
    await this.deleteKeys(deletes);
    await this.putAll(puts);
    await this.appendLog(note, [entry]);
    this.markDirty(note);
    await this.scheduleAlarm();
  }

  private async putAll(puts: Record<string, unknown>): Promise<void> {
    const keys = Object.keys(puts);
    for (let i = 0; i < keys.length; i += STORAGE_KEYS) {
      await this.state.storage.put(Object.fromEntries(keys.slice(i, i + STORAGE_KEYS).map((k) => [k, puts[k]])));
    }
  }

  private async deleteKeys(keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += STORAGE_KEYS) await this.state.storage.delete(keys.slice(i, i + STORAGE_KEYS));
  }

  /**
   * Adds to a note's replay log, after the ink itself is stored. The log is history: when it cannot be written, those
   * entries are left out of the replay and the ink stays saved.
   */
  private async appendLog(note: string, entries: LiveLogEntry[]): Promise<void> {
    let count = this.logCount[note] ?? 0;
    let chunk = this.logChunk[note] ?? 0;
    let tail = [...(this.logTail[note] ?? [])];
    let size = this.logSize[note] ?? 0;
    const puts: Record<string, unknown> = {};
    for (const entry of entries.flatMap(splitLogEntry)) {
      if (count >= LIVE_MAX_LOG_ENTRIES) break;
      const chars = JSON.stringify(entry).length;
      if (tail.length && (tail.length >= LOG_CHUNK || size + chars > LOG_CHUNK_CHARS)) {
        chunk += 1;
        tail = [];
        size = 0;
      }
      tail.push(entry);
      size += chars;
      count += 1;
      puts[chunkKey(note, chunk)] = tail;
    }
    if (!Object.keys(puts).length) return;
    puts[`ln:${note}`] = count;
    puts[`lc:${note}`] = chunk;
    try {
      await this.putAll(puts);
    } catch (err) {
      console.error('live_log_store_failed', err instanceof Error ? err.message : 'error');
      // The stored chunks stay as they are; the next entry starts a new one behind them.
      this.logChunk[note] = chunk + 1;
      this.logTail[note] = [];
      this.logSize[note] = 0;
      return;
    }
    this.logCount[note] = count;
    this.logChunk[note] = chunk;
    this.logTail[note] = tail;
    this.logSize[note] = size;
  }

  /** Replay log of one receipt, in its slot names (entries of notes it does not show are left out). */
  private async readLog(receiptId: string): Promise<LiveLogEntry[]> {
    const ref = this.receipts.get(receiptId);
    if (!ref) return [];
    const out: LiveLogEntry[] = [];
    for (const slot of ref.items) {
      const note = noteOf(ref, slot);
      const chunks = await this.state.storage.list<LiveLogEntry[]>({ prefix: `l:${note}:` });
      for (const [, c] of chunks) for (const e of c) out.push({ ...e, op: { ...e.op, item: slot } as LiveOp });
    }
    return out.sort((a, b) => a.ts - b.ts);
  }

  /**
   * One receipt's view of the room, in its slot names. `sheets` (the slots whose note has a sheet) and `sheetOpen`
   * (pads whose note may still take one) are left out when empty, so a room without sheets answers as before.
   */
  private roomState(receiptId: string, role: LiveRole): LiveRoomState {
    const ref = this.receipts.get(receiptId);
    const items: LiveRoomState['items'] = {};
    if (!ref) return { items, revealAnswers: false };
    const sheets: NonNullable<LiveRoomState['sheets']> = {};
    const sheetOpen: LiveItemKey[] = [];
    for (const slot of ref.items) {
      const note = noteOf(ref, slot);
      items[slot] = itemViewForRole(this.notes[note] ?? emptyItemState(), role, ref.revealAnswers);
      const sheet = this.sheets[note];
      if (sheet) sheets[slot] = sheet;
      else if (ref.memoEnabled && this.isOpen(note)) sheetOpen.push(slot);
    }
    return {
      items,
      revealAnswers: ref.revealAnswers,
      ...(Object.keys(sheets).length ? { sheets } : {}),
      ...(sheetOpen.length ? { sheetOpen } : {}),
    };
  }

  /* ------------------------------------------------------------ sockets */

  private forEachSocket(fn: (ws: WebSocket, tag: SocketTag) => void): void {
    for (const ws of this.state.getWebSockets()) {
      const tag = ws.deserializeAttachment() as SocketTag | null;
      if (tag) fn(ws, tag);
    }
  }

  private slotFor(tag: SocketTag, note: string): LiveItemKey | null {
    const ref = this.receipts.get(tag.receiptId);
    return ref && ref.memoEnabled ? slotOf(ref, note) : null;
  }

  private presence(except?: WebSocket): LivePresence {
    let teachers = 0;
    let students = 0;
    this.forEachSocket((ws, tag) => {
      if (ws === except) return;
      if (tag.role === 'teacher') teachers += 1;
      else students += 1;
    });
    return { teachers, students };
  }

  private sendHello(ws: WebSocket, tag: SocketTag): void {
    this.safeSend(ws, {
      t: 'hello',
      role: tag.role,
      clientId: tag.clientId,
      serverNow: Date.now(),
      state: this.roomState(tag.receiptId, tag.role),
      presence: this.presence(),
      acks: true,
    });
  }

  private broadcastRaw(msg: ServerMsg, except?: WebSocket): void {
    const text = JSON.stringify(msg);
    for (const ws of this.state.getWebSockets()) {
      if (ws === except) continue;
      try {
        ws.send(text);
      } catch {
        // socket closing
      }
    }
  }

  private broadcastPresence(except?: WebSocket): void {
    this.broadcastRaw({ t: 'presence', presence: this.presence(except) }, except);
  }

  private broadcastReveal(receiptId: string): void {
    const ref = this.receipts.get(receiptId);
    if (!ref) return;
    this.forEachSocket((ws, tag) => {
      if (tag.receiptId !== receiptId) return;
      this.safeSend(ws, { t: 'reveal', value: ref.revealAnswers });
      if (tag.role === 'teacher') return;
      for (const slot of ref.items) {
        const it = this.notes[noteOf(ref, slot)];
        if (it) this.safeSend(ws, { t: 'item', item: slot, state: itemViewForRole(it, 'student', ref.revealAnswers) });
      }
    });
  }

  private safeSend(ws: WebSocket, msg: ServerMsg): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // socket closing
    }
  }

  private allow(clientId: string): boolean {
    const now = Date.now();
    const b = this.buckets.get(clientId) ?? { tokens: RATE_BURST, at: now };
    b.tokens = Math.min(RATE_BURST, b.tokens + ((now - b.at) / 1000) * RATE_PER_SEC);
    b.at = now;
    if (b.tokens < 1) {
      this.buckets.set(clientId, b);
      return false;
    }
    b.tokens -= 1;
    this.buckets.set(clientId, b);
    return true;
  }

  /* ------------------------------------------------------------ retention */

  /**
   * A receipt stopped sharing or expired: close its sockets, drop its Supabase rows, delete notes nobody shows.
   * False when some of it is left for later (the DB could not be reached).
   */
  private async dropReceipt(receiptId: string, reason: 'expired' | 'revoked', caseHint?: string): Promise<boolean> {
    const dropped = this.receipts.get(receiptId);
    this.forEachSocket((ws, tag) => {
      if (tag.receiptId !== receiptId) return;
      try {
        ws.close(4410, reason);
      } catch {
        // ignore
      }
    });
    this.receipts.delete(receiptId);
    this.missing.delete(receiptId);
    this.authorised.delete(receiptId);
    await this.state.storage.delete([`r:${receiptId}`, `ms:${receiptId}`]);
    let copyGone = true;
    if (hasSupabaseConfig(this.env)) {
      try {
        const res = await sbAdminFetch(this.env, `/rest/v1/receipt_solutions?receipt_id=eq.${encodeURIComponent(receiptId)}`, {
          method: 'DELETE',
          headers: { Prefer: 'return=minimal' },
        });
        copyGone = res.ok;
      } catch (err) {
        copyGone = false;
        console.error('live_purge_supabase_failed', err);
      }
    }
    const caseId = dropped?.caseId ?? caseHint ?? this.gcCaseId ?? undefined;
    if (caseId && this.wouldDeleteNotes() && !(await this.adoptActiveCaseReceipts(caseId, receiptId, reason === 'expired'))) {
      // Could not confirm which receipts still show these notes: keep every note and retry later.
      this.gcCaseId = caseId;
      await this.state.storage.put('gc', caseId);
      if (reason === 'expired' && (await this.state.storage.get('gs')) === undefined) await this.state.storage.put('gs', Date.now());
      await this.scheduleAlarm();
      return false;
    }
    await this.collectGarbage();
    return copyGone;
  }

  /**
   * Drops the receipts the DB no longer shares. The Worker normally tells the room; this finds what it could not tell:
   * a purge that failed, or a case deleted straight in the DB (its rows are missing: see `noteMissing`). Asks at most
   * once a minute.
   */
  private async dropUnshared(now: number): Promise<void> {
    if (!hasSupabaseConfig(this.env) || !this.receipts.size) return;
    if (now < this.shareCheckedAt + SHARE_CHECK_MS || now < this.shareCheckFailedAt + GC_RETRY_MS) return;
    const ids = [...this.receipts.keys()];
    const asked = new Map(ids.map((id) => [id, this.authorised.get(id) ?? 0] as const));
    const shared = new Set<string>();
    const ended = new Set<string>();
    try {
      for (let i = 0; i < ids.length; i += 100) {
        for (const r of await this.readShareRows(ids.slice(i, i + 100))) (r.share_enabled === false ? ended : shared).add(String(r.id));
      }
      // Not one of them there: ask whether this key can see any receipt at all before believing it.
      if (!shared.size && !ended.size && !(await this.dbShowsReceipts())) throw new Error('no receipt is visible');
    } catch (err) {
      this.shareCheckFailedAt = now;
      console.error('live_share_check_failed', err instanceof Error ? err.message : 'error');
      return;
    }
    this.shareCheckFailedAt = 0;
    this.shareCheckedAt = now;
    this.changedSinceShareCheck = false;
    await this.state.storage.put('ck', now);
    for (const id of ids) {
      if (!this.receipts.has(id)) continue;
      if (shared.has(id)) {
        await this.foundAgain(id);
        continue;
      }
      // The Worker authorised it while the answer was on its way: that read is newer. Ask again in a minute.
      if ((this.authorised.get(id) ?? 0) !== asked.get(id)) {
        this.changedSinceShareCheck = true;
        continue;
      }
      if (ended.has(id)) {
        // Deleting ink cannot be undone, so the row has to say it twice.
        const again = await this.readShareRows([id]).catch(() => null);
        if (again?.[0]?.share_enabled !== false || (this.authorised.get(id) ?? 0) !== asked.get(id)) {
          this.changedSinceShareCheck = true;
          continue;
        }
      } else if (!(await this.noteMissing(id, now))) {
        continue;
      }
      await this.dropReceipt(id, 'revoked');
      if (!this.loaded) return; // room emptied
    }
  }

  private async readShareRows(ids: string[]): Promise<Array<{ id?: unknown; share_enabled?: unknown }>> {
    const res = await sbAdminFetch(this.env, `/rest/v1/receipts?id=in.(${ids.map(encodeURIComponent).join(',')})&select=id,share_enabled`);
    const rows = res.ok ? ((await res.json()) as unknown) : null;
    if (!Array.isArray(rows)) throw new Error(`share state ${res.status}`);
    return rows as Array<{ id?: unknown; share_enabled?: unknown }>;
  }

  private async dbShowsReceipts(): Promise<boolean> {
    const res = await sbAdminFetch(this.env, '/rest/v1/receipts?select=id&limit=1');
    const rows = res.ok ? ((await res.json()) as unknown) : null;
    return Array.isArray(rows) && rows.length > 0;
  }

  /**
   * The DB has no row for this receipt. That is one of two things: it was deleted, or the DB is not what it was a moment
   * ago (a restored backup). Keep the ink, stop its pages from writing until the Worker authorises them again, and count
   * the days. True when the row has been away long enough to delete.
   */
  private async noteMissing(receiptId: string, now: number): Promise<boolean> {
    const prev = this.missing.get(receiptId);
    if (!prev) {
      this.forEachSocket((ws, tag) => {
        if (tag.receiptId !== receiptId) return;
        try {
          ws.close(CLOSE_RECHECK, 'recheck');
        } catch {
          // already closed
        }
      });
    }
    const row: MissingRow = !prev
      ? { since: now, last: now, checks: 1 }
      : now - prev.last >= MISSING_CHECK_GAP_MS
        ? { ...prev, last: now, checks: prev.checks + 1 }
        : prev;
    if (row !== prev) {
      this.missing.set(receiptId, row);
      await this.state.storage.put(`ms:${receiptId}`, row);
    }
    return row.checks >= MISSING_CHECKS && now - row.since >= MISSING_MS;
  }

  /** The row is there: nothing is missing, and the DB copy gets what was written meanwhile. */
  private async foundAgain(receiptId: string): Promise<void> {
    if (!this.missing.delete(receiptId)) return;
    await this.state.storage.delete(`ms:${receiptId}`);
    const ref = this.receipts.get(receiptId);
    if (ref) for (const slot of ref.items) if (this.notes[noteOf(ref, slot)]) this.markDirty(noteOf(ref, slot));
  }

  /** Deletes notes no registered receipt maps; an empty room deletes everything. */
  private async collectGarbage(): Promise<void> {
    if (this.gcCaseId) {
      this.gcCaseId = null;
      await this.state.storage.delete(['gc', 'gs']);
    }
    if (!this.receipts.size) {
      await this.state.storage.deleteAlarm();
      await this.state.storage.deleteAll();
      this.notes = {};
      this.sheets = {};
      this.erased = {};
      this.logCount = {};
      this.logTail = {};
      this.logChunk = {};
      this.logSize = {};
      this.dirty.clear();
      this.dirtyGen.clear();
      this.shareCheckedAt = 0;
      this.shareCheckFailedAt = 0;
      this.changedSinceShareCheck = false;
      this.missing.clear();
      this.authorised.clear();
      this.loaded = false;
      return;
    }
    await this.collectUnusedNotes();
    await this.scheduleAlarm();
  }

  private usedNotes(): Set<string> {
    const used = new Set<string>();
    for (const r of this.receipts.values()) for (const slot of r.items) used.add(noteOf(r, slot));
    return used;
  }

  private wouldDeleteNotes(): boolean {
    const used = this.usedNotes();
    return [...Object.keys(this.notes), ...Object.keys(this.logCount), ...Object.keys(this.sheets)].some((note) => !used.has(note));
  }

  /**
   * Case rooms: a receipt that was issued but never reached the room (registration failed) is still a reader of
   * its notes. Register every active receipt of the case from the DB; false when the DB could not be read. `confirm`: when
   * nobody asked for the deletion (an expiry), "none" from a DB that shows no receipt at all is doubted for a week.
   */
  private async adoptActiveCaseReceipts(caseId: string, skipReceiptId?: string, confirm = false): Promise<boolean> {
    if (!hasSupabaseConfig(this.env)) return true;
    try {
      const active = await loadActiveCaseMetas(this.env, caseId);
      if (confirm && !active.length && Date.now() - ((await this.state.storage.get<number>('gs')) ?? Date.now()) < MISSING_MS && !(await this.dbShowsReceipts())) return false;
      for (const meta of active) {
        if (meta.receiptId === skipReceiptId || meta.caseId !== caseId) continue;
        if (!this.receipts.has(meta.receiptId)) await this.upsertReceipt(meta);
      }
      return true;
    } catch (err) {
      console.error('live_case_adopt_failed', err);
      return false;
    }
  }

  private async collectUnusedNotes(): Promise<void> {
    const used = this.usedNotes();
    const known = new Set([...Object.keys(this.notes), ...Object.keys(this.logCount), ...Object.keys(this.sheets)]);
    for (const note of known) {
      if (used.has(note)) continue;
      // The sheet is a copy of the item, deleted with the note by the rule the note already has (contract 4.9).
      const keys = [`i:${note}`, `ln:${note}`, `lc:${note}`, `x:${note}`, `xe:${note}`, `sc:${note}`, `ea:${note}`, `sh:${note}`];
      for (const prefix of [`s:${note}:`, `l:${note}:`]) {
        for (const k of (await this.state.storage.list({ prefix })).keys()) keys.push(k);
      }
      await this.deleteKeys(keys);
      delete this.notes[note];
      delete this.sheets[note];
      delete this.erased[note];
      delete this.logCount[note];
      delete this.logTail[note];
      delete this.logChunk[note];
      delete this.logSize[note];
      this.dirty.delete(note);
      this.dirtyGen.delete(note);
    }
  }

  /* ------------------------------------------------------------ alarm: Supabase sync + expiry */

  private markDirty(note: string): void {
    const now = Date.now();
    if (!this.dirty.size) this.dirtySince = now;
    this.dirty.add(note);
    this.dirtyGen.set(note, (this.dirtyGen.get(note) ?? 0) + 1);
    this.lastChangeAt = now;
    this.changedSinceShareCheck = true;
  }

  private async scheduleAlarm(): Promise<void> {
    const times: number[] = [];
    if (this.dirty.size) {
      const due = Math.min(this.lastChangeAt + FLUSH_DEBOUNCE_MS, this.dirtySince + FLUSH_MAX_DELAY_MS);
      // Back off after failures (5 s, 10 s, 20 s … capped at 10 min) instead of hammering Supabase.
      const backoff = this.flushFailures ? Math.min(600_000, FLUSH_DEBOUNCE_MS * 2 ** this.flushFailures) : 0;
      times.push(Math.max(due, Date.now() + backoff));
    }
    for (const r of this.receipts.values()) {
      const exp = Date.parse(r.expiresAt);
      if (Number.isFinite(exp)) times.push(exp);
    }
    if (this.gcCaseId) times.push(Date.now() + GC_RETRY_MS);
    if (this.receipts.size && hasSupabaseConfig(this.env)) {
      const wait = this.changedSinceShareCheck ? SHARE_CHECK_MS : SHARE_CHECK_IDLE_MS;
      // A room that was never asked counts from now.
      const due = (this.shareCheckedAt || Date.now()) + wait;
      times.push(this.shareCheckFailedAt ? Math.max(due, this.shareCheckFailedAt + GC_RETRY_MS) : due);
    }
    if (!times.length) return;
    const when = Math.max(Date.now() + 50, Math.min(...times));
    const current = await this.state.storage.getAlarm();
    if (current === null || current > when || current < Date.now()) await this.state.storage.setAlarm(when);
  }

  async alarm(): Promise<void> {
    await this.ensureLoaded();
    const now = Date.now();
    for (const r of [...this.receipts.values()]) {
      const exp = Date.parse(r.expiresAt);
      if (Number.isFinite(exp) && now >= exp) await this.dropReceipt(r.receiptId, 'expired');
    }
    if (!this.loaded) return; // room emptied
    await this.dropUnshared(now);
    if (!this.loaded) return;
    if (this.gcCaseId && (await this.adoptActiveCaseReceipts(this.gcCaseId, undefined, (await this.state.storage.get('gs')) !== undefined))) {
      await this.collectGarbage();
      if (!this.loaded) return;
    }
    await this.flushNow();
    await this.scheduleAlarm();
  }

  /** Writes one summary row per (receipt, slot) for every dirty note; a receipt whose row is gone is set aside. */
  private async flushNow(): Promise<void> {
    // One at a time: a slow write that lands after a newer one would put the older state back, a submission taken away.
    const mine = this.flushing.then(() => this.flushOnce());
    this.flushing = mine.catch(() => undefined);
    await mine;
  }

  private async flushOnce(): Promise<void> {
    if (!this.dirty.size || !hasSupabaseConfig(this.env)) return;
    const notes = new Set(this.dirty);
    const gens = new Map([...notes].map((n) => [n, this.dirtyGen.get(n) ?? 0] as const));
    let failed = false;
    for (const ref of [...this.receipts.values()]) {
      // Dropped while an earlier write was in flight (revoked/expired): never write its rows again.
      if (!this.receipts.has(ref.receiptId) || this.missing.has(ref.receiptId)) continue;
      const rows = ref.items
        .filter((slot) => notes.has(noteOf(ref, slot)))
        .map((slot) => {
          const it = this.notes[noteOf(ref, slot)] ?? emptyItemState();
          return {
            receipt_id: ref.receiptId,
            teacher_id: ref.teacherId,
            item_key: slot,
            strokes: it.strokes,
            pages: it.pages,
            answer: it.answer,
            result: it.result,
            teacher_verdict: it.teacherVerdict,
            submitted_at: it.submittedAt,
            submit_count: it.submitCount,
            stroke_count: it.strokes.length,
            last_student_at: it.lastStudentAt ? new Date(it.lastStudentAt).toISOString() : null,
            updated_at: new Date().toISOString(),
          };
        });
      if (!rows.length) continue;
      try {
        const res = await sbAdminFetch(this.env, '/rest/v1/receipt_solutions?on_conflict=receipt_id,item_key', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(rows),
        });
        if (res.ok) continue;
        const detail = (await res.json().catch(() => null)) as { code?: string } | null;
        if (res.status === 409 && detail?.code === '23503') {
          // The receipt row is not there (deleted, or a DB that was restored): `dropUnshared` decides when that is final.
          await this.noteMissing(ref.receiptId, Date.now());
          // Another receipt of the case may show these notes without ever having reached the room.
          if (ref.caseId) await this.adoptActiveCaseReceipts(ref.caseId, ref.receiptId);
          continue;
        }
        failed = true;
        console.error('live_flush_failed', res.status, detail?.code ?? '');
      } catch (err) {
        failed = true;
        console.error('live_flush_exception', err);
      }
    }
    if (failed) {
      this.flushFailures += 1;
      return;
    }
    // A note that changed meanwhile (new op, or a receipt that joined it, e.g. adopted after a 23503) stays
    // dirty, so the next flush writes it for every receipt registered by then.
    for (const [n, g] of gens) if ((this.dirtyGen.get(n) ?? 0) === g) this.dirty.delete(n);
    if (this.dirty.size) this.dirtySince = Date.now();
    this.flushFailures = 0;
  }

  private async saveRevealToSupabase(ref: ReceiptRef, value: boolean): Promise<void> {
    if (!hasSupabaseConfig(this.env)) return;
    try {
      await sbAdminFetch(
        this.env,
        `/rest/v1/receipts?id=eq.${encodeURIComponent(ref.receiptId)}&teacher_id=eq.${encodeURIComponent(ref.teacherId)}`,
        { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ reveal_answers: value }) },
      );
    } catch (err) {
      console.error('live_reveal_save_failed', err);
    }
  }

  /** The DB copy of a receipt, by slot; empty when there is none. Throws `CopyUnread` when it could not be read. */
  private async loadFromSupabase(receiptId: string): Promise<Partial<Record<LiveItemKey, LiveItemState>>> {
    const out: Partial<Record<LiveItemKey, LiveItemState>> = {};
    try {
      const res = await sbAdminFetch(
        this.env,
        `/rest/v1/receipt_solutions?receipt_id=eq.${encodeURIComponent(receiptId)}&select=item_key,strokes,pages,answer,result,teacher_verdict,submitted_at,submit_count,last_student_at`,
      );
      const rows = res.ok ? ((await res.json()) as Array<Record<string, unknown>>) : null;
      if (!Array.isArray(rows)) throw new Error(`copy ${res.status}`);
      for (const r of rows) {
        if (!isLiveItemKey(r.item_key)) continue;
        out[r.item_key] = {
          strokes: Array.isArray(r.strokes) ? (r.strokes as LiveStroke[]) : [],
          pages: Number(r.pages) || 1,
          answer: (r.answer as LiveItemState['answer']) ?? null,
          result: (r.result as LiveItemState['result']) ?? null,
          teacherVerdict: r.teacher_verdict === 'correct' || r.teacher_verdict === 'wrong' ? r.teacher_verdict : null,
          submittedAt: typeof r.submitted_at === 'string' ? r.submitted_at : null,
          submitCount: Number(r.submit_count) || 0,
          lastStudentAt: typeof r.last_student_at === 'string' ? Date.parse(r.last_student_at) : null,
        };
      }
    } catch (err) {
      console.error('live_load_supabase_failed', err);
      throw new CopyUnread();
    }
    return out;
  }
}
