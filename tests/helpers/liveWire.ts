import type { ClientMsg, LiveRoomMeta, ServerMsg } from '../../src/lib/live/protocol.ts';
import { callRoom, makeRoom, sendTo, type FakeSocket } from './fakeRoom.ts';

/**
 * A browser WebSocket in front of a real ReceiptRoom, with the Wi-Fi of a classroom: it can be up, down (sockets
 * do not open), or dead without anyone noticing (the socket still looks open and what is sent goes nowhere).
 */
export interface LiveWire {
  /** New sockets open. */
  online: boolean;
  /** The open socket looks fine, but nothing leaves or arrives. */
  dead: boolean;
  /** What leaves is applied by the room, but its answers are lost. */
  deaf: boolean;
  /** A room from before acknowledgements: it does not read the number and never answers with one. */
  oldServer: boolean;
  /** How many sockets have opened so far. */
  opened: number;
  /** Every message that reached the room, as sent. */
  reached: ClientMsg[];
  /** Delivers what others in the room caused since the last message of this client. */
  receive: () => void;
  /** The browser notices that the connection is gone. */
  drop: () => void;
  /** The student HTTP fallback against the same room. */
  exchange: (msgs: ClientMsg[]) => Promise<ServerMsg[]>;
  room: ReturnType<typeof makeRoom>['room'];
  storage: ReturnType<typeof makeRoom>['storage'];
  note: (key: string) => { answer: { text?: string; choiceId?: string } | null; submitCount: number; strokes: Array<{ id: string }> } | undefined;
}

export async function installLiveWire(meta: LiveRoomMeta, made = makeRoom()): Promise<LiveWire> {
  const { room, join, storage } = made;
  await callRoom(room, '/register', meta, { method: 'POST' });
  const sockets: Array<{ drop: () => void; pump: () => void; readyState: number }> = [];
  let seq = 0;
  const strip = (msg: ServerMsg): ServerMsg | null => {
    if (!wire.oldServer) return msg;
    if ((msg as { t: string }).t === 'ack') return null;
    if (msg.t === 'hello') {
      const { acks: _acks, ...rest } = msg as ServerMsg & { acks?: unknown };
      return rest as ServerMsg;
    }
    return msg;
  };
  const toRoom = (msg: ClientMsg): ClientMsg => {
    if (!wire.oldServer || (msg.t !== 'answer' && msg.t !== 'submit')) return msg;
    const { cid: _cid, ...rest } = msg as ClientMsg & { cid?: string };
    return rest as ClientMsg;
  };
  const wire: LiveWire = {
    online: true,
    dead: false,
    deaf: false,
    oldServer: false,
    opened: 0,
    reached: [],
    receive: () => sockets.at(-1)?.pump(),
    drop: () => sockets.at(-1)?.drop(),
    exchange: async (msgs) => {
      if (!wire.online) throw new TypeError('offline');
      wire.reached.push(...msgs);
      const res = await callRoom(room, '/exchange', meta, { method: 'POST', body: JSON.stringify({ msgs: msgs.map(toRoom) }) });
      const { replies } = (await res.json()) as { replies: ServerMsg[] };
      if (wire.deaf) throw new TypeError('answer lost');
      return replies.map(strip).filter((m): m is ServerMsg => m !== null);
    },
    room,
    storage,
    note: (key) => (room as unknown as { notes: Record<string, never> }).notes[key],
  };

  class WireSocket {
    static readonly OPEN = 1;
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: ((ev: { code: number; reason: string }) => void) | null = null;
    private ws: FakeSocket | null = null;
    private read = 0;
    constructor(readonly url: string) {
      sockets.push(this);
      setTimeout(() => {
        if (this.readyState === 3) return;
        if (!wire.online) {
          this.readyState = 3;
          this.onclose?.({ code: 1006, reason: '' });
          return;
        }
        this.readyState = 1;
        wire.opened += 1;
        const clientId = `S${(seq += 1)}`;
        this.ws = join('student', clientId, meta.receiptId);
        (room as unknown as { sendHello: (ws: unknown, tag: unknown) => void }).sendHello(this.ws, { role: 'student', clientId, receiptId: meta.receiptId });
        this.onopen?.();
        this.pump();
      }, 1);
    }
    pump() {
      while (this.ws && this.read < this.ws.sent.length) {
        const msg = strip(this.ws.sent[this.read]);
        this.read += 1;
        if (msg && !wire.dead && !wire.deaf && this.readyState === 1) this.onmessage?.({ data: JSON.stringify(msg) });
      }
    }
    send(text: string) {
      if (wire.dead || !this.ws) return;
      const msg = JSON.parse(text) as ClientMsg;
      wire.reached.push(msg);
      void sendTo(room, this.ws, toRoom(msg)).then(() => this.pump());
    }
    close() {
      this.readyState = 3;
      this.ws?.close(1000, 'bye');
    }
    drop() {
      this.readyState = 3;
      this.ws?.close(1006, '');
      this.onclose?.({ code: 1006, reason: '' });
    }
  }
  Object.defineProperty(globalThis, 'WebSocket', { value: WireSocket, configurable: true, writable: true });
  return wire;
}
