import type { LiveItemKey } from '../../lib/live/protocol.ts';
import type { LiveSolutionStatus } from '../../lib/live/useLiveSolution.ts';

export const WRITING_ACTIVE_WINDOW_MS = 2 * 60 * 1000;

export function liveItemLabel(item: LiveItemKey): string {
  return item === 'problem' ? '핵심 문제' : '재구성 문항';
}

export function stageLabel(stage: string): string {
  switch (stage) {
    case 'scan':
      return 'S · 출발점';
    case 'express':
      return 'E · 사고 드러내기';
    case 'feedback':
      return 'P · 피드백';
    case 'reflect':
      return 'S · 메타인지 성찰';
    default:
      return stage;
  }
}

export function parseTimestampMs(ts: string | number | null | undefined): number | null {
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (typeof ts === 'string' && ts.trim()) {
    const parsed = Date.parse(ts);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function isRecentlyWriting(
  lastStudentAt: string | number | null | undefined,
  now = Date.now(),
): boolean {
  const ms = parseTimestampMs(lastStudentAt);
  if (ms === null) return false;
  return now - ms <= WRITING_ACTIVE_WINDOW_MS && now - ms >= -30_000;
}

export function formatShortTime(ts: string | number | null | undefined): string {
  const ms = parseTimestampMs(ts);
  if (ms === null) return '';
  const d = new Date(ms);
  return d.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
}

export function formatShortDateTime(ts: string | number | null | undefined): string {
  const ms = parseTimestampMs(ts);
  if (ms === null) return '-';
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function formatReplayClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export interface ConnectionChipInfo {
  label: string;
  tone: 'live' | 'warn' | 'muted' | 'danger';
}

export function connectionChipInfo(status: LiveSolutionStatus): ConnectionChipInfo {
  switch (status) {
    case 'live':
      return { label: '실시간', tone: 'live' };
    case 'connecting':
      return { label: '연결 중', tone: 'muted' };
    case 'reconnecting':
      return { label: '재연결 중', tone: 'warn' };
    case 'fallback':
      return { label: '저속 모드', tone: 'warn' };
    case 'closed':
      return { label: '연결 종료', tone: 'danger' };
    default:
      return { label: '꺼짐', tone: 'muted' };
  }
}
