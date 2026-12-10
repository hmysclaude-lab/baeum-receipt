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
      const keys = [`i:${note}`, `ln:${note}`];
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
