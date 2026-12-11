import type { LiveRoomMeta, ServerMsg } from '../../src/lib/live/protocol.ts';
import { ReceiptRoom } from '../../worker/live/receiptRoom.ts';
import type { WorkerEnv } from '../../worker/env.ts';

/** In-memory stand-ins for Durable Object storage and hibernating sockets, for room tests. */

export class FakeStorage {
  map = new Map<string, unknown>();
  alarm: number | null = null;
  puts = 0;
  async get<T>(k: string) {
    return this.map.has(k) ? (structuredClone(this.map.get(k)) as T) : undefined;
  }
  async put(k: string | Record<string, unknown>, v?: unknown) {
    this.puts += 1;
    if (typeof k === 'string') this.map.set(k, structuredClone(v));
    else {
      if (Object.keys(k).length > 128) throw new Error('put: more than 128 keys in one call');
      for (const [kk, vv] of Object.entries(k)) this.map.set(kk, structuredClone(vv));
    }
  }
  async delete(k: string | string[]) {
    if (Array.isArray(k) && k.length > 128) throw new Error('delete: more than 128 keys in one call');
    for (const x of Array.isArray(k) ? k : [k]) this.map.delete(x);
  }
  async list<T>({ prefix }: { prefix: string }) {
    const out = new Map<string, T>();
    for (const k of [...this.map.keys()].sort()) if (k.startsWith(prefix)) out.set(k, structuredClone(this.map.get(k)) as T);
    return out;
  }
  async deleteAll() {
    this.map.clear();
  }
  async getAlarm() {
    return this.alarm;
  }
  async setAlarm(t: number) {
    this.alarm = t;
  }
  async deleteAlarm() {
    this.alarm = null;
  }
}

export class FakeSocket {
  sent: ServerMsg[] = [];
  closed: { code: number; reason: string } | null = null;
  private att: unknown = null;
  send(t: string) {
    this.sent.push(JSON.parse(t));
  }
  close(code: number, reason: string) {
    this.closed = { code, reason };
  }
  serializeAttachment(a: unknown) {
    this.att = a;
  }
  deserializeAttachment() {
    return this.att;
  }
  ops() {
    return this.sent.filter((m): m is Extract<ServerMsg, { t: 'op' }> => m.t === 'op');
  }
  items() {
    return this.sent.filter((m): m is Extract<ServerMsg, { t: 'item' }> => m.t === 'item');
  }
  /** Every message of one kind, in the order received. */
  of<T extends ServerMsg['t']>(t: T): Array<Extract<ServerMsg, { t: T }>> {
    return this.sent.filter((m): m is Extract<ServerMsg, { t: T }> => m.t === t);
  }
  last<T extends ServerMsg['t']>(t: T): Extract<ServerMsg, { t: T }> | undefined {
    return this.of(t).at(-1);
  }
}

export const testEnv = { SUPABASE_URL: 'https://test.supabase.co', SUPABASE_ANON_KEY: 'anon', SUPABASE_SERVICE_ROLE_KEY: 'svc' } as WorkerEnv;

export function makeRoom(storage = new FakeStorage(), env: WorkerEnv = testEnv) {
  const sockets: FakeSocket[] = [];
  const state = { storage, acceptWebSocket: (ws: FakeSocket) => sockets.push(ws), getWebSockets: () => sockets.filter((s) => !s.closed) };
  const room = new ReceiptRoom(state as unknown as DurableObjectState, env);
  const join = (role: 'student' | 'teacher', clientId: string, receiptId: string) => {
    const ws = new FakeSocket();
    state.acceptWebSocket(ws);
    ws.serializeAttachment({ role, clientId, receiptId });
    return ws;
  };
  return { room, storage, join };
}

/** Calls the room the way the Worker does: the receipt facts ride in `x-live-meta`. */
export const callRoom = (room: ReceiptRoom, path: string, meta: LiveRoomMeta, init: RequestInit = {}) =>
  room.fetch(new Request(`https://room${path}`, { ...init, headers: { 'x-live-meta': JSON.stringify(meta), ...(init.headers as Record<string, string> | undefined) } }));

export const postRoom = (room: ReceiptRoom, path: string, meta: LiveRoomMeta, body: unknown) =>
  callRoom(room, path, meta, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });

export const sendTo = (room: ReceiptRoom, ws: FakeSocket, msg: unknown) => room.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(msg));
