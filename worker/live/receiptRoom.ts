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
  type LivePresence,
  type LiveRole,
  type LiveRoomMeta,
  type LiveRoomState,
  type LiveStroke,
  type ServerMsg,
} from '../../src/lib/live/protocol.ts';
import { applyLiveOp, gradeStudentAnswer, itemViewForRole, roomViewForRole } from '../../src/lib/live/reducer.ts';

/**
 * ReceiptRoom — one Durable Object per receipt (`idFromName(receiptId)`): the authoritative copy of the student's
 * solution pads while they are being written, the co-writing hub, and the replay log.
 *
 * Only the Worker talks to it (it has no public route). Every request carries `x-live-meta` (receipt facts the
 * Worker just read from Supabase after checking the token/ticket) and, for sockets, `x-live-role`.
 *
 * Storage (SQLite-backed KV):
 *   meta                 LiveRoomMeta
 *   i:<item>             item fields except strokes
 *   s:<item>:<strokeId>  one stroke each (cheap per-op writes)
 *   log:n                number of log entries;  l:<chunk6>  up to 200 entries each
 * Supabase `receipt_solutions` gets a debounced summary + current strokes (teacher inbox, recovery).
 */

interface SocketTag {
  role: LiveRole;
  clientId: string;
}

const LOG_CHUNK = 200;
const FLUSH_DEBOUNCE_MS = 5_000;
const FLUSH_MAX_DELAY_MS = 30_000;
// A paste of a few hundred strokes arrives as one op each; allow that burst, then ~60 msgs/s sustained.
const RATE_PER_SEC = 60;
const RATE_BURST = 600;

type ItemFields = Omit<LiveItemState, 'strokes'>;

function chunkKey(n: number): string {
  return `l:${String(n).padStart(6, '0')}`;
}

function newClientId(role: LiveRole): string {
  return `${role[0]}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export class ReceiptRoom {
  private loaded = false;
  private meta: LiveRoomMeta | null = null;
  private items: Partial<Record<LiveItemKey, LiveItemState>> = {};
  private revealAnswers = false;
  private logCount = 0;
  private logTail: LiveLogEntry[] = [];
  private dirty = new Set<LiveItemKey>();
  private dirtySince = 0;
  private lastChangeAt = 0;
  private flushFailures = 0;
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
    await this.ensureLoaded(meta);

    switch (url.pathname) {
      case '/connect':
        return this.connect(request);
      case '/exchange':
        return this.exchange(request);
      case '/workspace':
        return Response.json({ state: this.roomState('teacher'), log: await this.readLog() });
      case '/meta':
        // Worker already saved the new flags to Supabase (PATCH /api/receipts/:id); just tell the sockets.
        this.broadcastReveal();
        return Response.json({ ok: true });
      case '/purge':
        await this.purge('revoked');
        return Response.json({ ok: true });
      default:
        return new Response('not found', { status: 404 });
    }
  }

  private connect(request: Request): Response {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    const role = request.headers.get('x-live-role') === 'teacher' ? 'teacher' : 'student';
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    const tag: SocketTag = { role, clientId: newClientId(role) };
    this.state.acceptWebSocket(server, [role]);
    server.serializeAttachment(tag);
    this.sendHello(server, tag);
    this.broadcastPresence();
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Student HTTP fallback: apply the batch, answer with what the socket would have received (hello first). */
  private async exchange(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => null)) as { msgs?: unknown } | null;
    const msgs = Array.isArray(body?.msgs) ? body.msgs.slice(0, 200) : [];
    const tag: SocketTag = { role: 'student', clientId: 'http-student' };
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
      state: this.roomState('student'),
      presence: this.presence(),
    };
    return Response.json({ replies: [hello, ...replies] });
  }

  /* ------------------------------------------------------------ WebSocket hibernation handlers */

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const tag = ws.deserializeAttachment() as SocketTag | null;
    if (!tag) return;
    await this.ensureLoaded(null);
    if (!this.meta) {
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
        const cur = this.items[msg.op.item] ?? emptyItemState();
        this.safeSend(ws, {
          t: 'reject',
          cid: msg.cid,
          reason: 'rate',
          item: msg.op.item,
          state: itemViewForRole(cur, tag.role, this.revealAnswers),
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
      this.broadcast({ t: 'cursor-hide', from: tag.clientId }, ws);
    }
    this.broadcastPresence(ws);
    await this.scheduleAlarm();
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  /* ------------------------------------------------------------ message handling */

  private async handle(
    tag: SocketTag,
    msg: ClientMsg,
    reply: (m: ServerMsg) => void,
    origin?: WebSocket,
  ): Promise<void> {
    const meta = this.meta;
    if (!meta) return;
    const now = Date.now();
    const allowedItem = (item: LiveItemKey) => meta.memoEnabled && meta.items.includes(item);

    switch (msg.t) {
      case 'ping':
        reply({ t: 'pong', serverNow: now });
        return;
      case 'cursor':
        if (allowedItem(msg.item)) {
          this.broadcast({ t: 'cursor', from: tag.clientId, by: tag.role, item: msg.item, x: msg.x, y: msg.y }, origin);
        }
        return;
      case 'cursor-hide':
        this.broadcast({ t: 'cursor-hide', from: tag.clientId }, origin);
        return;
      case 'op': {
        const item = msg.op.item;
        if (!allowedItem(item)) {
          reply({ t: 'reject', cid: msg.cid, reason: 'disabled' });
          return;
        }
        const cur = this.items[item] ?? emptyItemState();
        const res = applyLiveOp(cur, msg.op, tag.role, now);
        if (!res.ok) {
          reply({ t: 'reject', cid: msg.cid, reason: res.reason, item, state: itemViewForRole(cur, tag.role, this.revealAnswers) });
          return;
        }
        this.items[item] = res.state;
        await this.persistOp(item, cur, res.state, { ts: now, by: tag.role, op: res.op });
        // Everyone (sender included) gets the stamped op; the sender clears its pending edit by `cid`.
        this.broadcast({ t: 'op', ts: now, by: tag.role, from: tag.clientId, cid: msg.cid, op: res.op });
        if (!origin) reply({ t: 'op', ts: now, by: tag.role, from: tag.clientId, cid: msg.cid, op: res.op });
        return;
      }
      case 'answer': {
        if (tag.role !== 'student' || !allowedItem(msg.item)) return;
        const cur = this.items[msg.item] ?? emptyItemState();
        await this.updateItem(msg.item, { ...cur, answer: msg.answer, lastStudentAt: now }, reply, !origin);
        return;
      }
      case 'submit': {
        if (tag.role !== 'student' || !allowedItem(msg.item)) return;
        const cur = this.items[msg.item] ?? emptyItemState();
        const result = gradeStudentAnswer(meta.answerKey, msg.item, cur.answer);
        await this.updateItem(
          msg.item,
          {
            ...cur,
            result,
            submittedAt: new Date(now).toISOString(),
            submitCount: cur.submitCount + 1,
            lastStudentAt: now,
          },
          reply,
          !origin,
        );
        await this.flushNow();
        return;
      }
      case 'verdict': {
        if (tag.role !== 'teacher' || !allowedItem(msg.item)) return;
        const cur = this.items[msg.item] ?? emptyItemState();
        await this.updateItem(msg.item, { ...cur, teacherVerdict: msg.verdict }, reply, !origin);
        await this.flushNow();
        return;
      }
      case 'reveal': {
        if (tag.role !== 'teacher') return;
        this.revealAnswers = msg.value;
        meta.revealAnswers = msg.value;
        await this.state.storage.put('meta', meta);
        await this.saveRevealToSupabase(msg.value);
        this.broadcastReveal();
        return;
      }
    }
  }

  private async updateItem(
    item: LiveItemKey,
    next: LiveItemState,
    reply: (m: ServerMsg) => void,
    replyToo: boolean,
  ): Promise<void> {
    this.items[item] = next;
    const { strokes: _s, ...fields } = next;
    await this.state.storage.put(`i:${item}`, fields satisfies ItemFields);
    this.markDirty(item);
    for (const ws of this.state.getWebSockets()) {
      const tag = ws.deserializeAttachment() as SocketTag | null;
      if (tag) this.safeSend(ws, { t: 'item', item, state: itemViewForRole(next, tag.role, this.revealAnswers) });
    }
    if (replyToo) reply({ t: 'item', item, state: itemViewForRole(next, 'student', this.revealAnswers) });
    await this.scheduleAlarm();
  }

  /* ------------------------------------------------------------ state, storage, log */

  private async ensureLoaded(meta: LiveRoomMeta | null): Promise<void> {
    if (meta) {
      this.meta = meta;
      this.revealAnswers = meta.revealAnswers;
    }
    if (this.loaded) {
      if (meta) await this.state.storage.put('meta', meta);
      return;
    }
    const stored = await this.state.storage.get<LiveRoomMeta>('meta');
    if (!this.meta && stored) {
      this.meta = stored;
      this.revealAnswers = stored.revealAnswers;
    }
    if (meta) await this.state.storage.put('meta', meta);

    const fields = await this.state.storage.list<ItemFields>({ prefix: 'i:' });
    const strokes = await this.state.storage.list<LiveStroke>({ prefix: 's:' });
    const items: Partial<Record<LiveItemKey, LiveItemState>> = {};
    for (const [k, f] of fields) {
      const key = k.slice(2);
      if (isLiveItemKey(key)) items[key] = { ...emptyItemState(), ...f, strokes: [] };
    }
    for (const [k, s] of strokes) {
      const key = k.split(':')[1];
      if (!isLiveItemKey(key)) continue;
      (items[key] ??= emptyItemState()).strokes.push(s);
    }
    for (const it of Object.values(items)) it?.strokes.sort((a, b) => a.t0 - b.t0 || (a.id < b.id ? -1 : 1));

    if (!fields.size && !strokes.size && this.meta && hasSupabaseConfig(this.env)) {
      // Fresh object (or storage lost): recover from the Supabase copy.
      Object.assign(items, await this.loadFromSupabase(this.meta.receiptId));
    }
    this.items = items;
    this.logCount = (await this.state.storage.get<number>('log:n')) ?? 0;
    const tailIndex = Math.floor(Math.max(0, this.logCount - 1) / LOG_CHUNK);
    this.logTail = this.logCount ? ((await this.state.storage.get<LiveLogEntry[]>(chunkKey(tailIndex))) ?? []) : [];
    this.loaded = true;
    await this.scheduleAlarm();
  }

  private async persistOp(item: LiveItemKey, before: LiveItemState, after: LiveItemState, entry: LiveLogEntry): Promise<void> {
    const puts: Record<string, unknown> = {};
    const deletes: string[] = [];
    const op = entry.op;
    if (op.kind === 'add') puts[`s:${item}:${op.stroke.id}`] = after.strokes.find((s) => s.id === op.stroke.id);
    if (op.kind === 'update') for (const s of op.strokes) puts[`s:${item}:${s.id}`] = s;
    if (op.kind === 'erase') for (const id of op.ids) deletes.push(`s:${item}:${id}`);
    if (op.kind === 'page' || before.lastStudentAt !== after.lastStudentAt || before.pages !== after.pages) {
      const { strokes: _s, ...fields } = after;
      puts[`i:${item}`] = fields;
    }
    if (this.logCount < LIVE_MAX_LOG_ENTRIES) {
      const index = Math.floor(this.logCount / LOG_CHUNK);
      if (this.logCount % LOG_CHUNK === 0) this.logTail = [];
      this.logTail.push(entry);
      this.logCount += 1;
      puts[chunkKey(index)] = this.logTail;
      puts['log:n'] = this.logCount;
    }
    if (deletes.length) await this.state.storage.delete(deletes);
    await this.state.storage.put(puts);
    this.markDirty(item);
    await this.scheduleAlarm();
  }

  private async readLog(): Promise<LiveLogEntry[]> {
    const chunks = await this.state.storage.list<LiveLogEntry[]>({ prefix: 'l:' });
    const out: LiveLogEntry[] = [];
    for (const [, c] of chunks) out.push(...c);
    return out;
  }

  private roomState(role: LiveRole): LiveRoomState {
    const items: LiveRoomState['items'] = {};
    for (const key of this.meta?.items ?? []) items[key] = this.items[key] ?? emptyItemState();
    return roomViewForRole({ items, revealAnswers: this.revealAnswers }, role);
  }

  /* ------------------------------------------------------------ broadcast & presence */

  private presence(except?: WebSocket): LivePresence {
    let teachers = 0;
    let students = 0;
    for (const ws of this.state.getWebSockets()) {
      if (ws === except) continue;
      const tag = ws.deserializeAttachment() as SocketTag | null;
      if (tag?.role === 'teacher') teachers += 1;
      else if (tag) students += 1;
    }
    return { teachers, students };
  }

  private sendHello(ws: WebSocket, tag: SocketTag): void {
    this.safeSend(ws, {
      t: 'hello',
      role: tag.role,
      clientId: tag.clientId,
      serverNow: Date.now(),
      state: this.roomState(tag.role),
      presence: this.presence(),
    });
  }

  private broadcast(msg: ServerMsg, except?: WebSocket): void {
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
    this.broadcast({ t: 'presence', presence: this.presence(except) }, except);
  }

  private broadcastReveal(): void {
    this.broadcast({ t: 'reveal', value: this.revealAnswers });
    for (const ws of this.state.getWebSockets()) {
      const tag = ws.deserializeAttachment() as SocketTag | null;
      if (!tag || tag.role === 'teacher') continue;
      for (const key of this.meta?.items ?? []) {
        const it = this.items[key];
        if (it) this.safeSend(ws, { t: 'item', item: key, state: itemViewForRole(it, 'student', this.revealAnswers) });
      }
    }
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

  /* ------------------------------------------------------------ alarm: Supabase sync + expiry */

  private markDirty(item: LiveItemKey): void {
    const now = Date.now();
    if (!this.dirty.size) this.dirtySince = now;
    this.dirty.add(item);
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
    const exp = this.meta ? Date.parse(this.meta.expiresAt) : NaN;
    if (Number.isFinite(exp)) times.push(exp);
    if (!times.length) return;
    const when = Math.max(Date.now() + 50, Math.min(...times));
    const current = await this.state.storage.getAlarm();
    if (current === null || current > when || current < Date.now()) await this.state.storage.setAlarm(when);
  }

  async alarm(): Promise<void> {
    await this.ensureLoaded(null);
    const exp = this.meta ? Date.parse(this.meta.expiresAt) : NaN;
    if (Number.isFinite(exp) && Date.now() >= exp) {
      await this.purge('expired');
      return;
    }
    await this.flushNow();
    await this.scheduleAlarm();
  }

  private async flushNow(): Promise<void> {
    if (!this.dirty.size || !this.meta || !hasSupabaseConfig(this.env)) return;
    const meta = this.meta;
    const keys = [...this.dirty];
    const rows = keys.map((key) => {
      const it = this.items[key] ?? emptyItemState();
      return {
        receipt_id: meta.receiptId,
        teacher_id: meta.teacherId,
        item_key: key,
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
    try {
      const res = await sbAdminFetch(this.env, '/rest/v1/receipt_solutions?on_conflict=receipt_id,item_key', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify(rows),
      });
      if (res.ok) {
        for (const k of keys) this.dirty.delete(k);
        this.flushFailures = 0;
        return;
      }
      const detail = (await res.json().catch(() => null)) as { code?: string } | null;
      if (res.status === 409 && detail?.code === '23503') {
        // The receipt row is gone (deleted by the teacher or cascade): nothing to keep.
        await this.purge('revoked');
        return;
      }
      this.flushFailures += 1;
      console.error('live_flush_failed', res.status, detail?.code ?? '');
    } catch (err) {
      this.flushFailures += 1;
      console.error('live_flush_exception', err);
    }
  }

  private async saveRevealToSupabase(value: boolean): Promise<void> {
    if (!this.meta || !hasSupabaseConfig(this.env)) return;
    try {
      await sbAdminFetch(
        this.env,
        `/rest/v1/receipts?id=eq.${encodeURIComponent(this.meta.receiptId)}&teacher_id=eq.${encodeURIComponent(this.meta.teacherId)}`,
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

  /** Retention: receipt expired or sharing turned off — drop every trace of the student's work. */
  private async purge(reason: 'expired' | 'revoked'): Promise<void> {
    for (const ws of this.state.getWebSockets()) {
      try {
        ws.close(4410, reason);
      } catch {
        // ignore
      }
    }
    const receiptId = this.meta?.receiptId;
    if (receiptId && hasSupabaseConfig(this.env)) {
      try {
        await sbAdminFetch(this.env, `/rest/v1/receipt_solutions?receipt_id=eq.${encodeURIComponent(receiptId)}`, {
          method: 'DELETE',
          headers: { Prefer: 'return=minimal' },
        });
      } catch (err) {
        console.error('live_purge_supabase_failed', err);
      }
    }
    await this.state.storage.deleteAlarm();
    await this.state.storage.deleteAll();
    this.items = {};
    this.logCount = 0;
    this.logTail = [];
    this.dirty.clear();
    this.meta = null;
    this.loaded = false;
  }
}
