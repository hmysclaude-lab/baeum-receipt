import { useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play, RefreshCw, RotateCcw } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Switch } from '@astryxdesign/core/Switch';
import {
  LIVE_MAX_PAGES,
  LIVE_PAGE_H,
  type LiveItemKey,
  type LiveLogEntry,
  type LiveStroke,
} from '../../lib/live/protocol.ts';
import { buildReplay, replayMarks, strokesAt } from '../../lib/live/replay.ts';
import type { SheetNote } from '../../lib/sheet/types.ts';
import { VariantScratchpadCanvas } from '../hsteps/VariantScratchpadCanvas.tsx';
import { formatReplayClock, liveItemLabel } from './liveStatus.ts';
import '../../styles/live.css';

const SPEEDS = [0.5, 1, 2, 4, 8] as const;
type ReplaySpeed = (typeof SPEEDS)[number];

const AUTHOR_PEN_COLOR: Record<'student' | 'teacher', string> = {
  student: '#1d56b8',
  teacher: '#e03131',
};

const AUTHOR_HIGHLIGHTER_COLOR: Record<'student' | 'teacher', string> = {
  student: '#b3e5fc',
  teacher: '#f8bbd0',
};

function recolorByAuthor(strokes: LiveStroke[]): LiveStroke[] {
  return strokes.map((s) => ({
    ...s,
    color:
      s.tool === 'highlighter'
        ? AUTHOR_HIGHLIGHTER_COLOR[s.author]
        : AUTHOR_PEN_COLOR[s.author],
  }));
}

function pagesNeededForLog(log: readonly LiveLogEntry[], item: LiveItemKey, minPages: number): number {
  let pages = Math.max(1, minPages);
  let maxY = 0;
  for (const e of log) {
    if (e.op.item !== item) continue;
    if (e.op.kind === 'page') {
      pages = Math.max(pages, e.op.pages);
    } else if (e.op.kind === 'add') {
      for (const p of e.op.stroke.points) if (p.y > maxY) maxY = p.y;
    } else if (e.op.kind === 'update') {
      for (const s of e.op.strokes) for (const p of s.points) if (p.y > maxY) maxY = p.y;
    }
  }
  return Math.min(LIVE_MAX_PAGES, Math.max(pages, Math.ceil(maxY / LIVE_PAGE_H)));
}

export interface ReplayPlayerProps {
  log: LiveLogEntry[];
  item: LiveItemKey;
  pages: number;
  /**
   * The item printed on the note's paper, from the live view (SHEET-CONTRACT 5.3): the strokes replay on it. null or
   * absent for blank paper. Not shown while nothing was written (the empty state stays).
   */
  sheet?: SheetNote | null;
  /** File name without extension for 「그림으로 저장」 on a sheet. */
  exportName?: string;
  loading?: boolean;
  onRefresh?: () => void;
}

export function ReplayPlayer({ log, item, pages, sheet = null, exportName, loading = false, onRefresh }: ReplayPlayerProps) {
  const [compressGaps, setCompressGaps] = useState(true);
  const [colorByAuthor, setColorByAuthor] = useState(true);
  const [speed, setSpeed] = useState<ReplaySpeed>(1);
  const [playing, setPlaying] = useState(false);
  const [timeMs, setTimeMs] = useState(0);

  const timeline = useMemo(
    () => buildReplay(log, item, { maxGapMs: compressGaps ? 1_500 : 0 }),
    [log, item, compressGaps],
  );
  const marks = useMemo(() => replayMarks(timeline), [timeline]);
  const replayPages = useMemo(() => pagesNeededForLog(log, item, pages), [log, item, pages]);

  const prevDurationRef = useRef<number>(timeline.duration);
  const initializedRef = useRef(false);

  // Start at the end on first load so teacher sees the full work; keep proportional scrubber position when toggling gap compression
  useEffect(() => {
    if (!initializedRef.current) {
      initializedRef.current = true;
      prevDurationRef.current = timeline.duration;
      setTimeMs(timeline.duration);
      return;
    }
    const prev = prevDurationRef.current;
    prevDurationRef.current = timeline.duration;
    setTimeMs((cur) => {
      if (timeline.duration <= 0) return 0;
      if (prev <= 0) return timeline.duration;
      const ratio = Math.max(0, Math.min(1, cur / prev));
      return Math.round(ratio * timeline.duration);
    });
  }, [timeline.duration]);

  // Playback animation loop
  useEffect(() => {
    if (!playing) return;
    if (timeline.duration <= 0) {
      setPlaying(false);
      return;
    }
    let raf = 0;
    let last = performance.now();
    const step = (now: number) => {
      const dt = Math.min(120, Math.max(0, now - last));
      last = now;
      let done = false;
      setTimeMs((cur) => {
        const next = cur + dt * speed;
        if (next >= timeline.duration) {
          done = true;
          return timeline.duration;
        }
        return next;
      });
      if (done) {
        setPlaying(false);
        return;
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing, speed, timeline.duration]);

  const visibleStrokes = useMemo(() => {
    const raw = strokesAt(timeline, timeMs);
    return colorByAuthor ? recolorByAuthor(raw) : raw;
  }, [timeline, timeMs, colorByAuthor]);

  const togglePlay = () => {
    if (timeline.events.length === 0) return;
    if (playing) {
      setPlaying(false);
      return;
    }
    if (timeMs >= timeline.duration - 10) {
      setTimeMs(0);
    }
    setPlaying(true);
  };

  const restart = () => {
    setPlaying(false);
    setTimeMs(0);
  };

  if (timeline.events.length === 0) {
    return (
      <div className="live-replay-empty">
        <EmptyState
          title="아직 리플레이할 필기 기록이 없습니다"
          description="학생이나 선생님이 메모장에 필기를 남기면 쓴 순서와 지운 획까지 그대로 재생할 수 있습니다."
          actions={
            onRefresh ? (
              <Button
                label="기록 다시 불러오기"
                variant="secondary"
                size="md"
                icon={<RefreshCw size={15} />}
                isLoading={loading}
                onClick={onRefresh}
              />
            ) : undefined
          }
        />
      </div>
    );
  }

  return (
    <div className="live-replay-wrap" data-replay-item={item}>
      <div className="live-replay-head">
        <div className="live-replay-legend">
          <Badge label={`총 ${timeline.strokeCount}획 기록`} variant="info" />
          <span className="live-legend-item">
            <span className="live-legend-dot is-student" aria-hidden="true" />
            학생 필기
          </span>
          <span className="live-legend-item">
            <span className="live-legend-dot is-teacher" aria-hidden="true" />
            교사 필기
          </span>
        </div>
        {onRefresh && (
          <Button
            label="최신 기록 불러오기"
            variant="ghost"
            size="md"
            icon={<RefreshCw size={14} />}
            isLoading={loading}
            onClick={onRefresh}
          />
        )}
      </div>

      {sheet ? (
        <VariantScratchpadCanvas
          key={`sheet-${sheet.hash}`}
          readOnly
          disabled
          sheet={sheet}
          exportName={exportName}
          strokes={visibleStrokes}
          onChange={() => {}}
          pages={replayPages}
          ariaLabel={`${liveItemLabel(item)} 풀이 리플레이 캔버스`}
        />
      ) : (
        <VariantScratchpadCanvas
          key="blank"
          readOnly
          disabled
          strokes={visibleStrokes}
          onChange={() => {}}
          pages={replayPages}
          ariaLabel={`${liveItemLabel(item)} 풀이 리플레이 캔버스`}
        />
      )}

      <div className="live-replay-controls">
        <div className="live-replay-transport">
          <Button
            label={playing ? '일시정지' : '재생'}
            variant="primary"
            size="md"
            icon={playing ? <Pause size={15} /> : <Play size={15} />}
            onClick={togglePlay}
          />
          <Button
            label="처음으로"
            variant="secondary"
            size="md"
            icon={<RotateCcw size={15} />}
            onClick={restart}
          />
          <span className="live-replay-clock" aria-live="off">
            {formatReplayClock(timeMs)} / {formatReplayClock(timeline.duration)}
          </span>
        </div>

        <div className="live-replay-scrubber-wrap">
          <input
            type="range"
            className="live-replay-scrubber"
            min={0}
            max={Math.max(1, Math.ceil(timeline.duration))}
            value={Math.min(Math.round(timeMs), Math.max(1, Math.ceil(timeline.duration)))}
            aria-label="리플레이 시점 이동"
            aria-valuetext={`${formatReplayClock(timeMs)} / ${formatReplayClock(timeline.duration)}`}
            onChange={(e) => {
              setPlaying(false);
              setTimeMs(Number(e.target.value));
            }}
          />
          {timeline.duration > 0 && marks.length > 0 && (
            <div className="live-replay-marks" aria-hidden="true">
              {marks.slice(0, 120).map((m, idx) => {
                const pct = Math.max(0, Math.min(100, (m.at / timeline.duration) * 100));
                const cls =
                  m.kind === 'erase'
                    ? 'is-erase'
                    : m.by === 'teacher'
                      ? 'is-teacher'
                      : 'is-student';
                return <span key={idx} className={`live-replay-mark ${cls}`} style={{ left: `${pct}%` }} />;
              })}
            </div>
          )}
        </div>

        <div className="live-replay-bottom">
          <div className="live-speed-group" role="group" aria-label="재생 배속">
            <span className="live-speed-label">배속</span>
            {SPEEDS.map((sp) => (
              <button
                key={sp}
                type="button"
                className={`live-speed-btn${speed === sp ? ' is-active' : ''}`}
                aria-pressed={speed === sp}
                onClick={() => setSpeed(sp)}
              >
                {sp}×
              </button>
            ))}
          </div>

          <div className="live-replay-switches">
            <Switch
              label="공백 줄이기"
              size="sm"
              value={compressGaps}
              onChange={(checked) => {
                setPlaying(false);
                setCompressGaps(checked);
              }}
            />
            <Switch
              label="학생·교사 색 구분"
              size="sm"
              value={colorByAuthor}
              onChange={setColorByAuthor}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
