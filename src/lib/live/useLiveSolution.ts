import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { VariantStroke } from '../../types/domain.ts';
import { exchangeStudentLive, fetchTeacherLiveUrl } from '../liveApi.ts';
import { LiveClient, type LiveClientOptions, type LiveStatus } from './liveClient.ts';
import {
  emptyItemState,
  type LiveItemKey,
  type LiveItemState,
  type LiveOp,
  type LivePresence,
  type LiveRole,
  type LiveRoomState,
  type LiveStroke,
  type ServerMsg,
  type StudentAnswer,
} from './protocol.ts';
import { applyLiveOp, canModify, diffStrokes } from './reducer.ts';
import type { SheetNote, SheetProposal, SheetRefusal } from '../sheet/types.ts';
import {
  SheetProposals,
  applySheetMessage,
  readRoomState,
  sheetStateFor,
  sheetVersionFor,
  type LiveSheetState,
} from './sheetClient.ts';

/**
 * React binding for one live receipt room (student or teacher).
 *
 * Pad wiring (VariantScratchpadCanvas in live mode):
 *   strokes        = live.strokesOf(item)
 *   onChange       = (next) => live.commitStrokes(item, next)
 *   isStrokeEditable = live.isEditable
 *   pages / onAddPage = live.pagesOf(item) / () => live.addPage(item)
 *   remoteCursors  = live.cursors.filter((c) => c.item === item)
 *   onCursorMove   = (x, y) => live.moveCursor(item, x, y)
 * New strokes should carry `t0`/`t1` (Date.now() at pen down/up) so replay keeps the real writing speed.
 *
 * The paper (contract 4.2–4.7; `useLivePadSheet` in src/lib/sheet/usePadSheet.ts reads these):
 *   sheetStateOf(item)  'unknown' before the first hello, then 'sheet' | 'open' | 'blank'
 *   sheetOf(item)       the room's sheet once it is 'sheet' (check `v` against SHEET_VERSIONS before drawing)
 *   proposeSheet        while 'open': the measured layout of the receipt's own item; the room decides once
 *   sheetRefusalOf      the room's final refusal of that proposal (the slot is then 'blank')
 * Every op carries `sv`, the version of the sheet the client draws on the slot, so the room can refuse ink from a
 * tab that does not draw the sheet the note has.
 */

export type LiveSolutionOptions =
  | { mode: 'student'; token: string; wsUrl: string | null; enabled: boolean }
  | { mode: 'teacher'; receiptId: string; enabled: boolean };

export interface RemoteCursor {
  from: string;
  by: LiveRole;
  item: LiveItemKey;
  x: number;
  y: number;
  at: number;
}

export type LiveSolutionStatus = LiveStatus | 'disabled';

export interface LiveSolutionApi {
  role: LiveRole;
  /**
   * 'disabled' only while the hook is not enabled. From the render in which it is enabled until its connection
   * says otherwise it is 'connecting', never 'disabled' or the 'closed' of a connection it has let go.
   */
  status: LiveSolutionStatus;
  /** Optimistic view for this role (server state + my unacknowledged edits). null until the first `hello`. */
  state: LiveRoomState | null;
  presence: LivePresence;
  /** Other participants' pointers (mine excluded), dropped after 5 s without movement. */
  cursors: RemoteCursor[];
  /** Last refusal or connection problem, in Korean for display. Cleared by the next accepted edit. */
  lastError: string | null;
  strokesOf: (item: LiveItemKey) => LiveStroke[];
  pagesOf: (item: LiveItemKey) => number;
  itemOf: (item: LiveItemKey) => LiveItemState;
  /** Feed the pad's onChange output; it is diffed into add/erase/update ops. */
  commitStrokes: (item: LiveItemKey, next: VariantStroke[]) => void;
  addPage: (item: LiveItemKey) => void;
  isEditable: (stroke: VariantStroke) => boolean;
  moveCursor: (item: LiveItemKey, x: number, y: number) => void;
  hideCursor: () => void;
  /** Student only. */
  setAnswer: (item: LiveItemKey, answer: StudentAnswer) => void;
  /** Student only. Result arrives as an `item` update (graded on the server). */
  submit: (item: LiveItemKey) => void;
  /** Teacher only. */
  setVerdict: (item: LiveItemKey, verdict: 'correct' | 'wrong' | null) => void;
  /** Teacher only. */
  setReveal: (value: boolean) => void;
  /**
   * The sheet printed on this slot's paper, as the room decided it (sanitized); null when the slot has none. A
   * sheet whose `v` is not in SHEET_VERSIONS cannot be drawn by this build: show the refresh line, write nothing.
   */
  sheetOf: (item: LiveItemKey) => SheetNote | null;
  /**
   * 'unknown' until the first hello; 'sheet' when the room holds a sheet for the slot; 'open' while the room may
   * still take one (and this client has neither written on the slot nor been finally refused); otherwise 'blank',
   * which stays blank paper.
   */
  sheetStateOf: (item: LiveItemKey) => 'unknown' | 'open' | 'sheet' | 'blank';
  /**
   * Proposes the measured layout of the receipt's own item for an 'open' slot (the room prints its own copy of the
   * item). Sent once, again after a reconnect while unanswered, and again 2 s apart up to 3 times when the room
   * could not read the receipt. Ignored when the slot is not open or the same proposal is already waiting.
   */
  proposeSheet: (item: LiveItemKey, proposal: SheetProposal) => void;
  /**
   * The room's final refusal of my proposal for this slot ('unavailable' only once the retries are spent); null
   * while there is none or while retrying. After a refusal the slot is 'blank' unless the room has a sheet.
   */
  sheetRefusalOf: (item: LiveItemKey) => SheetRefusal | null;
}

interface PendingOp {
  cid: string;
  op: LiveOp;
  /** The version of the sheet the op was written on (`sv`); undefined on blank paper. */
  sv?: number;
  /** Connection epoch it was sent on; -1 = not sent yet. */
  sentEpoch: number;
}

const CURSOR_THROTTLE_MS = 60;
const CURSOR_TTL_MS = 5_000;

const REJECT_TEXT: Record<string, string> = {
  forbidden: '선생님이 쓴 필기는 지우거나 옮길 수 없어요.',
  limit: '이 메모장에 쓸 수 있는 양을 넘었어요. 종이를 정리한 뒤 다시 써 주세요.',
  disabled: '이 영수증은 메모장이 꺼져 있어요.',
  expired: '영수증 공유 기간이 끝났어요.',
  rate: '너무 빠르게 보내고 있어요. 잠시 후 다시 써 주세요.',
  /** The note has a sheet this tab does not draw (contract 4.7). */
  reload: '화면을 새로 고친 뒤 다시 써 주세요.',
};

let cidSeq = 0;
const newCid = () => `c${Date.now().toString(36)}${(cidSeq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

function wsUrlFrom(httpOrWs: string): string {
  if (httpOrWs.startsWith('ws://') || httpOrWs.startsWith('wss://')) return httpOrWs;
  const u = new URL(httpOrWs, window.location.href);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  return u.toString();
}

/** The last status the connection of `key` reported. */
export interface ReportedLiveStatus {
  key: string;
  status: LiveStatus;
}

/**
 * The hook's status in a render: 'disabled' while it is off; otherwise what the connection of this `key` last
 * reported, and 'connecting' while there is no report for it, e.g. in the render in which the hook is enabled,
 * before its effect has started a client.
 */
export function liveSolutionStatus(enabled: boolean, key: string, reported: ReportedLiveStatus | null): LiveSolutionStatus {
  if (!enabled) return 'disabled';
  return reported && reported.key === key ? reported.status : 'connecting';
}

/**
 * Starts one connection of the hook (one run of its effect) and reports its status from the start: 'connecting'
 * at once, because a LiveClient starts in 'connecting' and reports only changes, so the hook's state would
 * otherwise keep 'disabled' (or an earlier client's last word) until the socket is live. `stop` lets the client
 * go first and closes it after, so neither its own 'closed' nor a late reply of its HTTP fallback reaches the
 * hook, and leaves 'connecting' for the next connection of the same key.
 */
export function startLiveConnection(opts: {
  key: string;
  createClient: (handlers: Pick<LiveClientOptions, 'onMessage' | 'onStatus'>) => LiveClient;
  report: (reported: ReportedLiveStatus) => void;
  onMessage: LiveClientOptions['onMessage'];
  /** Called after `report` for every status the client reports while it is attached. */
  onStatus: LiveClientOptions['onStatus'];
}): { client: LiveClient; stop: () => void } {
  let attached = true;
  const report = (status: LiveStatus) => opts.report({ key: opts.key, status });
  report('connecting');
  const client = opts.createClient({
    onMessage: (msg) => {
      if (attached) opts.onMessage(msg);
    },
    onStatus: (status) => {
      if (!attached) return;
      report(status);
      opts.onStatus(status);
    },
  });
  client.start();
  return {
    client,
    stop: () => {
      if (!attached) return;
      attached = false;
      client.close();
      report('connecting');
    },
  };
}

export function useLiveSolution(opts: LiveSolutionOptions): LiveSolutionApi {
  const role: LiveRole = opts.mode;
  const enabled = opts.enabled && (opts.mode === 'teacher' ? Boolean(opts.receiptId) : Boolean(opts.wsUrl));
  const key = opts.mode === 'teacher' ? `t:${opts.receiptId}` : `s:${opts.token}:${opts.wsUrl}`;

  const [reported, setReported] = useState<ReportedLiveStatus | null>(null);
  const status = liveSolutionStatus(enabled, key, reported);
  const [confirmed, setConfirmed] = useState<LiveRoomState | null>(null);
  const [pendingTick, setPendingTick] = useState(0);
  const [presence, setPresence] = useState<LivePresence>({ teachers: 0, students: 0 });
  const [cursors, setCursors] = useState<RemoteCursor[]>([]);
  const [lastError, setLastError] = useState<string | null>(null);
  /** Bumped when a proposal is settled or refused, so the sheet members are read again. */
  const [sheetTick, setSheetTick] = useState(0);

  const clientRef = useRef<LiveClient | null>(null);
  const confirmedRef = useRef<LiveRoomState | null>(null);
  const pendingRef = useRef<PendingOp[]>([]);
  const clientIdRef = useRef<string>('');
  const epochRef = useRef(0);
  const statusRef = useRef<LiveSolutionStatus>(status);
  const lastCursorSent = useRef(0);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const proposalsRef = useRef<SheetProposals | null>(null);
  if (!proposalsRef.current) {
    proposalsRef.current = new SheetProposals({
      send: (item, p) => {
        const client = clientRef.current;
        const st = statusRef.current;
        if (!client || (st !== 'live' && st !== 'fallback')) return false;
        client.send({ t: 'sheet', item, v: p.v, hash: p.hash, layout: p.layout });
        return true;
      },
      epoch: () => epochRef.current,
      later: (fn, ms) => {
        const id = setTimeout(fn, ms);
        return () => clearTimeout(id);
      },
      changed: () => setSheetTick((n) => n + 1),
    });
  }
  const proposals = proposalsRef.current;

  const commitConfirmed = useCallback((next: LiveRoomState | null) => {
    confirmedRef.current = next;
    setConfirmed(next);
  }, []);

  const sendPending = useCallback((onlyUnsent: boolean) => {
    const client = clientRef.current;
    if (!client) return;
    const st = statusRef.current;
    if (st !== 'live' && st !== 'fallback') return;
    for (const p of pendingRef.current) {
      if (onlyUnsent && p.sentEpoch === epochRef.current) continue;
      p.sentEpoch = epochRef.current;
      client.send(p.sv === undefined ? { t: 'op', cid: p.cid, op: p.op } : { t: 'op', cid: p.cid, op: p.op, sv: p.sv });
    }
  }, []);

  const handleMessage = useCallback(
    (msg: ServerMsg) => {
      const cur = confirmedRef.current;
      switch (msg.t) {
        case 'hello': {
          clientIdRef.current = msg.clientId;
          setPresence(msg.presence);
          const next = readRoomState(msg.state, cur);
          commitConfirmed(next);
          // Anything sent on an earlier connection may have been lost with it: send again (ops are idempotent).
          sendPending(true);
          proposalsRef.current?.hello(next);
          break;
        }
        case 'op': {
          if (cur) {
            const item = cur.items[msg.op.item] ?? emptyItemState();
            const res = applyLiveOp(item, msg.op, msg.by, msg.ts);
            if (res.ok) commitConfirmed({ ...cur, items: { ...cur.items, [msg.op.item]: res.state } });
          }
          if (msg.cid && msg.from === clientIdRef.current) {
            pendingRef.current = pendingRef.current.filter((p) => p.cid !== msg.cid);
            setPendingTick((n) => n + 1);
          }
          if (msg.by === role) setLastError(null);
          break;
        }
        case 'reject':
          pendingRef.current = pendingRef.current.filter((p) => p.cid !== msg.cid);
          setPendingTick((n) => n + 1);
          if (cur && msg.item && msg.state) {
            commitConfirmed({ ...cur, items: { ...cur.items, [msg.item]: msg.state } });
          }
          setLastError(REJECT_TEXT[msg.reason] || '변경 내용을 저장하지 못했어요. 다시 시도해 주세요.');
          break;
        case 'item':
          if (cur) commitConfirmed({ ...cur, items: { ...cur.items, [msg.item]: msg.state } });
          break;
        case 'presence':
          setPresence(msg.presence);
          break;
        case 'cursor':
          setCursors((list) => [
            ...list.filter((c) => c.from !== msg.from),
            { from: msg.from, by: msg.by, item: msg.item, x: msg.x, y: msg.y, at: Date.now() },
          ]);
          break;
        case 'cursor-hide':
          setCursors((list) => list.filter((c) => c.from !== msg.from));
          break;
        case 'reveal':
          if (cur) commitConfirmed({ ...cur, revealAnswers: msg.value });
          break;
        case 'sheet':
          if (cur) commitConfirmed(applySheetMessage(cur, msg));
          proposalsRef.current?.answer(msg.item, msg.sheet, msg.reason);
          break;
        case 'error':
          setLastError(REJECT_TEXT[msg.reason] || '실시간 연결이 종료되었어요. 새로고침해 주세요.');
          break;
        case 'pong':
          break;
      }
    },
    [commitConfirmed, role, sendPending],
  );

  useEffect(() => {
    if (!enabled) {
      statusRef.current = 'disabled';
      return;
    }
    pendingRef.current = [];
    commitConfirmed(null);
    proposalsRef.current?.reset();
    const o = optsRef.current;
    const connection = startLiveConnection({
      key,
      createClient: (handlers) => {
        const client = new LiveClient({
          ...handlers,
          resolveUrl: async () =>
            o.mode === 'teacher' ? wsUrlFrom(await fetchTeacherLiveUrl(o.receiptId)) : wsUrlFrom(o.wsUrl || ''),
          httpExchange: o.mode === 'student' ? (msgs) => exchangeStudentLive(o.token, msgs) : undefined,
        });
        clientRef.current = client;
        return client;
      },
      report: (next) => {
        statusRef.current = next.status;
        setReported((prev) => (prev && prev.key === next.key && prev.status === next.status ? prev : next));
      },
      onMessage: handleMessage,
      onStatus: (s) => {
        if (s === 'live') epochRef.current += 1;
        if (s === 'fallback') {
          sendPending(true);
          proposalsRef.current?.flush();
        }
      },
    });
    return () => {
      if (clientRef.current === connection.client) clientRef.current = null;
      connection.stop();
      proposalsRef.current?.reset();
    };
    // `key` captures every option that should open a new room connection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled]);

  // Drop stale pointers.
  useEffect(() => {
    if (!cursors.length) return;
    const id = setInterval(() => {
      const now = Date.now();
      setCursors((list) => {
        const next = list.filter((c) => now - c.at < CURSOR_TTL_MS);
        return next.length === list.length ? list : next;
      });
    }, 1_000);
    return () => clearInterval(id);
  }, [cursors.length]);

  /** Server state with my unacknowledged ops applied on top. */
  const state = useMemo<LiveRoomState | null>(() => {
    if (!confirmed) return null;
    if (!pendingRef.current.length) return confirmed;
    const items = { ...confirmed.items };
    const now = Date.now();
    for (const p of pendingRef.current) {
      const res = applyLiveOp(items[p.op.item] ?? emptyItemState(), p.op, role, now);
      if (res.ok) items[p.op.item] = res.state;
    }
    return { ...confirmed, items };
    // pendingTick re-runs this when the pending list changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confirmed, pendingTick, role]);

  const stateRef = useRef(state);
  stateRef.current = state;

  const itemOf = useCallback(
    (item: LiveItemKey): LiveItemState => stateRef.current?.items[item] ?? emptyItemState(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state],
  );
  const strokesOf = useCallback((item: LiveItemKey) => itemOf(item).strokes, [itemOf]);
  const pagesOf = useCallback((item: LiveItemKey) => itemOf(item).pages, [itemOf]);

  const queueOps = useCallback(
    (ops: LiveOp[]) => {
      if (!ops.length) return;
      // `sv` is the paper the op was written on, fixed now: an op written on blank paper stays one even if the
      // note gets its sheet before the op goes out (the room then refuses it rather than put it on the item).
      for (const op of ops) {
        const sv = sheetVersionFor(confirmedRef.current, op.item);
        pendingRef.current.push(sv === undefined ? { cid: newCid(), op, sentEpoch: -1 } : { cid: newCid(), op, sv, sentEpoch: -1 });
      }
      setPendingTick((n) => n + 1);
      sendPending(true);
    },
    [sendPending],
  );

  const isEditable = useCallback(
    (stroke: VariantStroke) => canModify(role, { author: (stroke as Partial<LiveStroke>).author ?? role }),
    [role],
  );

  const commitStrokes = useCallback(
    (item: LiveItemKey, next: VariantStroke[]) => {
      const prev = itemOf(item).strokes;
      const prevById = new Map(prev.map((s) => [s.id, s] as const));
      const diff = diffStrokes(prev, next);
      const ops: LiveOp[] = [];
      let refused = false;
      const erase = diff.erased.filter((id) => {
        const s = prevById.get(id);
        const ok = !s || canModify(role, s);
        if (!ok) refused = true;
        return ok;
      });
      if (erase.length) ops.push({ kind: 'erase', item, ids: erase });
      const updates: LiveStroke[] = [];
      for (const s of diff.updated) {
        const cur = prevById.get(s.id);
        if (cur && !canModify(role, cur)) {
          refused = true;
          continue;
        }
        updates.push({ ...s, author: cur?.author ?? role, t0: cur?.t0 ?? 0, t1: cur?.t1 ?? 0 });
      }
      if (updates.length) ops.push({ kind: 'update', item, strokes: updates });
      for (const s of diff.added) {
        const raw = s as Partial<LiveStroke>;
        const duration = typeof raw.t0 === 'number' && typeof raw.t1 === 'number' && raw.t1 >= raw.t0 ? raw.t1 - raw.t0 : 0;
        // Wire format: t0 = 0 and t1 = pen duration; the server stamps real times.
        ops.push({ kind: 'add', item, stroke: { ...s, author: role, t0: 0, t1: duration } });
      }
      if (refused) setLastError(REJECT_TEXT.forbidden);
      queueOps(ops);
    },
    [itemOf, queueOps, role],
  );

  const addPage = useCallback(
    (item: LiveItemKey) => queueOps([{ kind: 'page', item, pages: pagesOf(item) + 1 }]),
    [pagesOf, queueOps],
  );

  const moveCursor = useCallback((item: LiveItemKey, x: number, y: number) => {
    const now = Date.now();
    if (now - lastCursorSent.current < CURSOR_THROTTLE_MS) return;
    lastCursorSent.current = now;
    if (statusRef.current === 'live') clientRef.current?.send({ t: 'cursor', item, x, y });
  }, []);

  const hideCursor = useCallback(() => {
    if (statusRef.current === 'live') clientRef.current?.send({ t: 'cursor-hide' });
  }, []);

  const setAnswer = useCallback(
    (item: LiveItemKey, answer: StudentAnswer) => {
      if (role !== 'student') return;
      const cur = confirmedRef.current;
      if (cur) {
        const it = cur.items[item] ?? emptyItemState();
        commitConfirmed({ ...cur, items: { ...cur.items, [item]: { ...it, answer } } });
      }
      clientRef.current?.send({ t: 'answer', item, answer });
    },
    [commitConfirmed, role],
  );

  const submit = useCallback(
    (item: LiveItemKey) => {
      if (role !== 'student') return;
      sendPending(true);
      clientRef.current?.send({ t: 'submit', item });
    },
    [role, sendPending],
  );

  const setVerdict = useCallback(
    (item: LiveItemKey, verdict: 'correct' | 'wrong' | null) => {
      if (role === 'teacher') clientRef.current?.send({ t: 'verdict', item, verdict });
    },
    [role],
  );

  const setReveal = useCallback(
    (value: boolean) => {
      if (role === 'teacher') clientRef.current?.send({ t: 'reveal', value });
    },
    [role],
  );

  const sheetOf = useCallback(
    (item: LiveItemKey): SheetNote | null => stateRef.current?.sheets?.[item] ?? null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state],
  );

  const sheetStateOf = useCallback(
    (item: LiveItemKey): LiveSheetState =>
      sheetStateFor(stateRef.current, item, {
        refused: proposals.refusalOf(item) !== null,
        // My own ink on the slot (sent or not) closes the note when it lands.
        wrote: (stateRef.current?.items[item]?.strokes.length ?? 0) > 0 || pendingRef.current.some((p) => p.op.item === item),
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state, sheetTick, proposals],
  );

  const proposeSheet = useCallback(
    (item: LiveItemKey, proposal: SheetProposal) => proposals.propose(confirmedRef.current, item, proposal),
    [proposals],
  );

  const sheetRefusalOf = useCallback(
    (item: LiveItemKey): SheetRefusal | null => proposals.refusalOf(item),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sheetTick, proposals],
  );

  return {
    role,
    status,
    state,
    presence,
    cursors,
    lastError,
    strokesOf,
    pagesOf,
    itemOf,
    commitStrokes,
    addPage,
    isEditable,
    moveCursor,
    hideCursor,
    setAnswer,
    submit,
    setVerdict,
    setReveal,
    sheetOf,
    sheetStateOf,
    proposeSheet,
    sheetRefusalOf,
  };
}
