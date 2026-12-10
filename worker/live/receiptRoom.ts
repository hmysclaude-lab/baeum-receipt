import type { WorkerEnv } from '../env.ts';
import { hasSupabaseConfig, sbAdminFetch } from '../auth.ts';
import {
  LIVE_MAX_LOG_ENTRIES,
  emptyItemState,
  isLiveItemKey,
  parseClientMsg,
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
import { sanitizeAnswer } from '../../src/lib/live/protocol.ts';
import { exchangeable, parseExStrokes, planInkMerge, toExStroke } from '../ati/inkMerge.ts';
import { loadActiveCaseMetas } from '../routes/live.ts';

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
 *   ln:<note>                  log length;  l:<note>:<chunk6>  up to 200 entries (op.item = note key)
 *   gc                         caseId whose note cleanup waits for a DB read that failed (retried by alarm)
 *   x:<note>                   ATIMATH exchange state { seq, known: strokeId → hash } (worker/ati/inkMerge.ts)
 *   xe:<note>                  last ATIMATH submission event ids (idempotency)
 * Retention: a note lives while any active receipt maps it; when the last one is revoked or expires the note is
 * deleted, and an empty room deletes everything. Case receipts register at issuance; before deleting a note a
 * case room re-reads the case's active receipts from the DB (and keeps everything if it cannot). Supabase
 * `receipt_solutions` keeps one summary row per (receipt, slot) for the teacher inbox and recovery.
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

const LOG_CHUNK = 200;
const FLUSH_DEBOUNCE_MS = 5_000;
const FLUSH_MAX_DELAY_MS = 30_000;
const GC_RETRY_MS = 5 * 60_000;
// A paste of a few hundred strokes arrives as one op each; allow that burst, then ~60 msgs/s sustained.
const RATE_PER_SEC = 60;
const RATE_BURST = 600;

type ItemFields = Omit<LiveItemState, 'strokes'>;

const chunkKey = (note: string, n: number) => `l:${note}:${String(n).padStart(6, '0')}`;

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
  private loaded = false;
  private receipts = new Map<string, ReceiptRef>();
  private notes: Record<string, LiveItemState> = {};
  private logCount: Record<string, number> = {};
  private logTail: Record<string, LiveLogEntry[]> = {};
  private dirty = new Set<string>();
  /** Bumped on every markDirty: a flush only clears notes that did not change while it was writing. */
  private dirtyGen = new Map<string, number>();
  private dirtySince = 0;
  private lastChangeAt = 0;
  private flushFailures = 0;
  private gcCaseId: string | null = null;
  private buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: WorkerEnv,
  ) {}

  /* ------------------------------------------------------------ HTTP (from the Worker only) */

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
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
      await this.dropReceipt(meta.receiptId, 'revoked', meta.caseId);
      return Response.json({ ok: true });
    }
    await this.upsertReceipt(meta);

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
      const msg = parseClientMsg(JSON.stringify(raw));
      if (msg) await this.handle(tag, msg, (m) => replies.push(m));
    }
    const hello: ServerMsg = {
      t: 'hello',
      role: 'student',
      clientId: tag.clientId,
      serverNow: Date.now(),
      state: this.roomState(receiptId, 'student'),
      presence: this.presence(),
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
      this.safeSend(ws, { t: 'error', reason: 'bad_message' });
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
        const res = applyLiveOp(cur, msg.op, tag.role, now);
        if (!res.ok) {
          reply({ t: 'reject', cid: msg.cid, reason: res.reason, item: slot, state: itemViewForRole(cur, tag.role, ref.revealAnswers) });
          return;
        }
        this.notes[note] = res.state;
        await this.persistOp(note, cur, res.state, { ts: now, by: tag.role, op: { ...res.op, item: note } as LiveOp });
        // Every socket showing this note gets the stamped op in its own slot name; the sender clears its cid.
        this.forEachSocket((ws, t) => {
          const s = this.slotFor(t, note);
          if (s) {
            this.safeSend(ws, { t: 'op', ts: now, by: tag.role, from: tag.clientId, cid: msg.cid, op: { ...res.op, item: s } as LiveOp });
          }
        });
        if (!origin) reply({ t: 'op', ts: now, by: tag.role, from: tag.clientId, cid: msg.cid, op: res.op });
        return;
      }
      case 'answer': {
        if (tag.role !== 'student' || !allowedSlot(msg.item)) return;
        const note = noteOf(ref, msg.item);
        const cur = this.notes[note] ?? emptyItemState();
        await this.updateNote(note, { ...cur, answer: msg.answer, lastStudentAt: now }, tag, reply, !origin);
        return;
      }
      case 'submit': {
        if (tag.role !== 'student' || !allowedSlot(msg.item)) return;
        const note = noteOf(ref, msg.item);
        const cur = this.notes[note] ?? emptyItemState();
        const result = gradeStudentAnswer(ref.answerKey, msg.item, cur.answer);
        await this.updateNote(
          note,
          { ...cur, result, submittedAt: new Date(now).toISOString(), submitCount: cur.submitCount + 1, lastStudentAt: now },
          tag,
          reply,
          !origin,
        );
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

  private async updateNote(
    note: string,
    next: LiveItemState,
    tag: SocketTag,
    reply: (m: ServerMsg) => void,
    replyToo: boolean,
  ): Promise<void> {
    this.notes[note] = next;
    const { strokes: _s, ...fields } = next;
    await this.state.storage.put(`i:${note}`, fields satisfies ItemFields);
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
    const plan = planInkMerge({ current: before.strokes, known: ext.known, incoming, keepIds });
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
    return Response.json({
      rev: this.logCount[note] ?? 0,
      pending: plan.pending,
      // Strokes that cannot cross (below page 9, off the paper, ids ATIMATH would refuse) stay here only.
      ...(open ? { strokes: state.strokes.filter(exchangeable).map(toExStroke) } : {}),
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
      for (const entry of entries) {
        const count = this.logCount[note] ?? 0;
        if (count >= LIVE_MAX_LOG_ENTRIES) break;
        if (count % LOG_CHUNK === 0) this.logTail[note] = [];
        (this.logTail[note] ??= []).push(entry);
        this.logCount[note] = count + 1;
        // Copy: a later entry in this same batch may start the next chunk and must not empty this one.
        puts[chunkKey(note, Math.floor(count / LOG_CHUNK))] = [...this.logTail[note]];
      }
      puts[`ln:${note}`] = this.logCount[note] ?? 0;
    }
    const gone = [...deletes];
    for (let i = 0; i < gone.length; i += 128) await this.state.storage.delete(gone.slice(i, i + 128));
    const keys = Object.keys(puts);
    for (let i = 0; i < keys.length; i += 128) {
      await this.state.storage.put(Object.fromEntries(keys.slice(i, i + 128).map((k) => [k, puts[k]])));
    }
    if (entries.length) {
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
    this.logCount = {};
    this.logTail = {};
    const counts = await this.state.storage.list<number>({ prefix: 'ln:' });
    for (const [k, n] of counts) {
      const note = k.slice(3);
      this.logCount[note] = n;
      const tail = Math.floor(Math.max(0, n - 1) / LOG_CHUNK);
      this.logTail[note] = n ? ((await this.state.storage.get<LiveLogEntry[]>(chunkKey(note, tail))) ?? []) : [];
    }
    this.gcCaseId = (await this.state.storage.get<string>('gc')) ?? null;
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
    const prev = this.receipts.get(meta.receiptId);
    const ref: ReceiptRef = { ...meta, items: meta.items.filter(isLiveItemKey) };
    // Flags come from the Worker's fresh DB read; a live reveal toggle is saved to the DB before it broadcasts.
    this.receipts.set(ref.receiptId, ref);
    if (!prev || JSON.stringify(prev) !== JSON.stringify(ref)) await this.state.storage.put(`r:${ref.receiptId}`, ref);
    if (!prev && hasSupabaseConfig(this.env)) {
      const missing = ref.items.filter((slot) => {
        const note = noteOf(ref, slot);
        const n = this.notes[note];
        return !(this.logCount[note] || (n && (n.strokes.length || n.submitCount || n.answer)));
      });
      if (missing.length) {
        const recovered = await this.loadFromSupabase(ref.receiptId);
        for (const slot of missing) {
          const item = recovered[slot];
          if (!item) continue;
          const note = noteOf(ref, slot);
          this.notes[note] = item;
          const { strokes, ...fields } = item;
          const puts: Record<string, unknown> = { [`i:${note}`]: fields };
          for (const s of strokes) puts[`s:${note}:${s.id}`] = s;
          await this.state.storage.put(puts);
        }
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

  private async persistOp(note: string, before: LiveItemState, after: LiveItemState, entry: LiveLogEntry): Promise<void> {
    const puts: Record<string, unknown> = {};
    const deletes: string[] = [];
    const op = entry.op;
    if (op.kind === 'add') puts[`s:${note}:${op.stroke.id}`] = after.strokes.find((s) => s.id === op.stroke.id);
    if (op.kind === 'update') for (const s of op.strokes) puts[`s:${note}:${s.id}`] = s;
    if (op.kind === 'erase') for (const id of op.ids) deletes.push(`s:${note}:${id}`);
    if (op.kind === 'page' || before.lastStudentAt !== after.lastStudentAt || before.pages !== after.pages) {
      const { strokes: _s, ...fields } = after;
      puts[`i:${note}`] = fields;
    }
    const count = this.logCount[note] ?? 0;
    if (count < LIVE_MAX_LOG_ENTRIES) {
      const index = Math.floor(count / LOG_CHUNK);
      if (count % LOG_CHUNK === 0) this.logTail[note] = [];
      (this.logTail[note] ??= []).push(entry);
      this.logCount[note] = count + 1;
      puts[chunkKey(note, index)] = this.logTail[note];
      puts[`ln:${note}`] = this.logCount[note];
    }
    if (deletes.length) await this.state.storage.delete(deletes);
    await this.state.storage.put(puts);
    this.markDirty(note);
    await this.scheduleAlarm();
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

  private roomState(receiptId: string, role: LiveRole): LiveRoomState {
    const ref = this.receipts.get(receiptId);
    const items: LiveRoomState['items'] = {};
    if (!ref) return { items, revealAnswers: false };
    for (const slot of ref.items) {
      items[slot] = itemViewForRole(this.notes[noteOf(ref, slot)] ?? emptyItemState(), role, ref.revealAnswers);
    }
    return { items, revealAnswers: ref.revealAnswers };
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

  /** A receipt stopped sharing or expired: close its sockets, drop its Supabase rows, delete notes nobody shows. */
  private async dropReceipt(receiptId: string, reason: 'expired' | 'revoked', caseHint?: string): Promise<void> {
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
    await this.state.storage.delete(`r:${receiptId}`);
    if (hasSupabaseConfig(this.env)) {
      try {
        await sbAdminFetch(this.env, `/rest/v1/receipt_solutions?receipt_id=eq.${encodeURIComponent(receiptId)}`, {
          method: 'DELETE',
          headers: { Prefer: 'return=minimal' },
        });
      } catch (err) {
        console.error('live_purge_supabase_failed', err);
      }
    }
    const caseId = dropped?.caseId ?? caseHint ?? this.gcCaseId ?? undefined;
    if (caseId && this.wouldDeleteNotes() && !(await this.adoptActiveCaseReceipts(caseId, receiptId))) {
      // Could not confirm which receipts still show these notes: keep every note and retry later.
      this.gcCaseId = caseId;
      await this.state.storage.put('gc', caseId);
      await this.scheduleAlarm();
      return;
    }
    await this.collectGarbage();
  }

  /** Deletes notes no registered receipt maps; an empty room deletes everything. */
  private async collectGarbage(): Promise<void> {
    if (this.gcCaseId) {
      this.gcCaseId = null;
      await this.state.storage.delete('gc');
    }
    if (!this.receipts.size) {
      await this.state.storage.deleteAlarm();
      await this.state.storage.deleteAll();
      this.notes = {};
      this.logCount = {};
      this.logTail = {};
      this.dirty.clear();
      this.dirtyGen.clear();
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
    return [...Object.keys(this.notes), ...Object.keys(this.logCount)].some((note) => !used.has(note));
  }

  /**
   * Case rooms: a receipt that was issued but never reached the room (registration failed) is still a reader of
   * its notes. Register every active receipt of the case from the DB; false when the DB could not be read.
   */
  private async adoptActiveCaseReceipts(caseId: string, skipReceiptId?: string): Promise<boolean> {
    if (!hasSupabaseConfig(this.env)) return true;
    try {
      for (const meta of await loadActiveCaseMetas(this.env, caseId)) {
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
    const known = new Set([...Object.keys(this.notes), ...Object.keys(this.logCount)]);
    for (const note of known) {
      if (used.has(note)) continue;
      const keys = [`i:${note}`, `ln:${note}`, `x:${note}`, `xe:${note}`];
      for (const prefix of [`s:${note}:`, `l:${note}:`]) {
        for (const k of (await this.state.storage.list({ prefix })).keys()) keys.push(k);
      }
      for (let i = 0; i < keys.length; i += 128) await this.state.storage.delete(keys.slice(i, i + 128));
      delete this.notes[note];
      delete this.logCount[note];
      delete this.logTail[note];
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
    if (this.gcCaseId && (await this.adoptActiveCaseReceipts(this.gcCaseId))) {
      await this.collectGarbage();
      if (!this.loaded) return;
    }
    await this.flushNow();
    await this.scheduleAlarm();
  }

  /** Writes one summary row per (receipt, slot) for every dirty note; a receipt whose row is gone is dropped. */
  private async flushNow(): Promise<void> {
    if (!this.dirty.size || !hasSupabaseConfig(this.env)) return;
    const notes = new Set(this.dirty);
    const gens = new Map([...notes].map((n) => [n, this.dirtyGen.get(n) ?? 0] as const));
    let failed = false;
    for (const ref of [...this.receipts.values()]) {
      // Dropped while an earlier write was in flight (revoked/expired): never write its rows again.
      if (!this.receipts.has(ref.receiptId)) continue;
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
          // The receipt row is gone (deleted by the teacher or cascade): stop showing its notes.
          await this.dropReceipt(ref.receiptId, 'revoked');
          if (!this.loaded) return;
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

  private async loadFromSupabase(receiptId: string): Promise<Partial<Record<LiveItemKey, LiveItemState>>> {
    const out: Partial<Record<LiveItemKey, LiveItemState>> = {};
    try {
      const res = await sbAdminFetch(
        this.env,
        `/rest/v1/receipt_solutions?receipt_id=eq.${encodeURIComponent(receiptId)}&select=item_key,strokes,pages,answer,result,teacher_verdict,submitted_at,submit_count,last_student_at`,
      );
      if (!res.ok) return out;
      const rows = (await res.json().catch(() => [])) as Array<Record<string, unknown>>;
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
    }
    return out;
  }
}
