import { getAccessToken } from './supabase.ts';
import { timeoutSignal } from './timeoutSignal.ts';
import type { ClientMsg, LiveItemKey, LiveLogEntry, LiveRoomState, ServerMsg } from './live/protocol.ts';
import type { SheetItem } from './sheet/types.ts';
import { readRoomState } from './live/sheetClient.ts';

/**
 * REST side of live solutions (teacher inbox, workspace + replay log, tickets; student HTTP fallback).
 * The realtime side is src/lib/live/useLiveSolution.ts.
 */

export interface SubmissionItemSummary {
  key: LiveItemKey;
  submittedAt: string | null;
  submitCount: number;
  /** Auto-grade of the last submission (null = needs the teacher). */
  correct: boolean | null;
  teacherVerdict: 'correct' | 'wrong' | null;
  lastStudentAt: string | null;
  strokeCount: number;
  /** 「탐구에서 보기」: this problem is also a slide of the student's ATIMATH run (open in a new tab). */
  atiUrl?: string;
}

export interface SubmissionSummary {
  receiptId: string;
  caseId: string | null;
  serialNo: string;
  stage: string;
  studentLabel: string;
  unitLabel: string;
  createdAt: string;
  expiresAt: string;
  shareEnabled: boolean;
  memoEnabled: boolean;
  revealAnswers: boolean;
  /** Pads are case notes shared with the same student's other receipts. */
  shared: boolean;
  items: SubmissionItemSummary[];
}

export interface LiveWorkspace {
  receiptId: string;
  serialNo: string;
  studentLabel: string;
  unitLabel: string;
  items: LiveItemKey[];
  state: LiveRoomState;
  /** Append-only edit history for replay (`buildReplay`). */
  log: LiveLogEntry[];
  /**
   * What this receipt prints on a sheet, per pad slot: the item built from the receipt's whitelisted snapshot,
   * exactly as the room builds its own copy (`source` of `useLivePadSheet` for the teacher; a slot without an item
   * is missing). The printed sheet itself is `state.sheets[slot]`, which can differ (contract 5.2, 5.10).
   */
  sheetItems?: Partial<Record<LiveItemKey, SheetItem>>;
}

export class LiveApiError extends Error {
  override readonly name = 'LiveApiError';
  constructor(
    message: string,
    readonly status: number,
    /** Our server said so itself (its JSON answer), not a firewall or proxy on the way. */
    readonly answered = false,
  ) {
    super(message);
  }
}

async function call<T>(path: string, init: RequestInit = {}, auth = true): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  if (auth) {
    const token = await getAccessToken();
    if (!token) throw new LiveApiError('로그인이 필요합니다.', 401);
    headers.set('Authorization', `Bearer ${token}`);
  }
  let res: Response;
  try {
    res = await fetch(path, { ...init, headers });
  } catch {
    throw new LiveApiError('서버와 연결이 끊어졌습니다. 네트워크 상태를 확인해 주세요.', 0);
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new LiveApiError(String(data.error || `요청 실패 (${res.status})`), res.status, typeof data.error === 'string');
  return data as T;
}

/** Teacher inbox (제출함): every receipt with the memo pad on, newest activity first. */
export async function fetchSubmissions(): Promise<SubmissionSummary[]> {
  const res = await call<{ items: SubmissionSummary[] }>('/api/receipts/submissions');
  return res.items || [];
}

/** Full state + replay log of one receipt, for the teacher view. Its sheets are sanitized as the socket's are. */
export async function fetchLiveWorkspace(receiptId: string): Promise<LiveWorkspace> {
  const ws = await call<LiveWorkspace>(`/api/receipts/${encodeURIComponent(receiptId)}/live/workspace`);
  return ws.state && typeof ws.state === 'object' ? { ...ws, state: readRoomState(ws.state) } : ws;
}

/** Short-lived (60 s) WebSocket URL for the teacher to join a receipt's room. */
export async function fetchTeacherLiveUrl(receiptId: string): Promise<string> {
  const res = await call<{ wsUrl: string }>(`/api/receipts/${encodeURIComponent(receiptId)}/live/ticket`, { method: 'POST' });
  return res.wsUrl;
}

/** Teacher toggles on an issued receipt. Turning sharing off deletes the student's solution (retention rule). */
export function patchReceiptLive(
  receiptId: string,
  patch: { revealAnswers?: boolean; memoEnabled?: boolean },
): Promise<{ ok: true; revealAnswers: boolean; memoEnabled: boolean }> {
  return call(`/api/receipts/${encodeURIComponent(receiptId)}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

const EXCHANGE_LIMIT_MS = 20_000;

/** Student HTTP fallback when WebSockets are blocked: send queued messages, receive what the room would push. */
export async function exchangeStudentLive(token: string, msgs: ClientMsg[]): Promise<ServerMsg[]> {
  const res = await call<{ replies: ServerMsg[] }>(
    `/api/public/receipts/${encodeURIComponent(token)}/live`,
    // A request that hangs must not hold back the ones after it; what it carried is sent again.
    { method: 'POST', body: JSON.stringify({ msgs }), signal: timeoutSignal(EXCHANGE_LIMIT_MS) },
    false,
  );
  return res.replies || [];
}
