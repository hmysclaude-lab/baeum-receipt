import { useCallback, useEffect, useRef, useState } from 'react';
import { Bell } from 'lucide-react';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Button } from '@astryxdesign/core/Button';
import type { DiagnosticQuestion, HStepsStage, StudentCase } from '../types/domain.ts';
import type { AiJobDetail, AiJobKind, AiJobSummary } from '../lib/aiJobsTypes.ts';
import type { AiJobResults } from '../lib/aiJobExecute.ts';
import { AI_JOBS_CHANGED, getAiJob, listAiJobs, markAiJobApplied, markAiJobRead } from '../lib/aiJobClient.ts';
import { aiSourceKey, type RecoveredRevision } from '../lib/aiJobApply.ts';
import { applyJobToSavedCase, fetchAiCase, hasAppliedAiJob } from '../lib/aiJobCase.ts';
import { MathText } from './MathText.tsx';
import { ExamItem } from './exam/ExamItem.tsx';
import { BaeumFigureView } from './figure/BaeumFigureView.tsx';

const titles: Record<AiJobKind, string> = {
  scan: '선수 진단 질문',
  express: '학생 풀이 진단',
  feedback: '피드백 전략',
  'simpler-question': '한 단계 쉬운 질문',
  reconstruct: '동형문항 생성',
  batch: '난이도별 문항 묶음',
  'revise-item': '문항 수정안',
  'redraw-figure': '그림 생성·수정',
};
const statuses = { queued: '접수', running: '진행 중', completed: '완료', failed: '실패' };
const dateFormat = new Intl.DateTimeFormat('ko-KR', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

function Questions({ items }: { items: DiagnosticQuestion[] }) {
  return (
    <ol>
      {items.map((q) => (
        <li key={q.id}>
          <MathText text={q.text} />
          {q.answer && (
            <p>
              <MathText text={`정답 · ${q.answer}`} />
            </p>
          )}
        </li>
      ))}
    </ol>
  );
}
function ResultContent({ detail }: { detail: AiJobDetail }) {
  const output = detail.result;
  if (!output) return <p>{detail.job.error?.message || '결과를 기다리고 있습니다.'}</p>;
  switch (detail.job.kind) {
    case 'scan': {
      const { result } = output as AiJobResults['scan'];
      return (
        <>
          <MathText text={result.problemSummary} />
          <Questions items={result.questions} />
        </>
      );
    }
    case 'express': {
      const { result } = output as AiJobResults['express'];
      return (
        <>
          <p>
            <MathText text={result.transcript} />
          </p>
          <p>
            <MathText text={result.diagnosis} />
          </p>
          <p>
            <MathText text={result.remedy} />
          </p>
          <Questions items={result.questions} />
        </>
      );
    }
    case 'feedback':
      return (
        <ul>
          {(output as AiJobResults['feedback']).result.strategies.map((s, i) => (
            <li key={i}>
              <strong>{s.name}</strong>
              <p>
                <MathText text={s.how} />
              </p>
            </li>
          ))}
        </ul>
      );
    case 'simpler-question':
      return <Questions items={[(output as AiJobResults['simpler-question']).question]} />;
    case 'redraw-figure': {
      const { figure, note } = output as AiJobResults['redraw-figure'];
      return figure ? (
        <BaeumFigureView figure={figure} fallbackUrl="" caption={figure.caption} alt={figure.caption} />
      ) : (
        <p>{note || '그림을 생성하지 못했습니다.'}</p>
      );
    }
    default: {
      const items =
        detail.job.kind === 'revise-item'
          ? [(output as AiJobResults['revise-item']).item]
          : (output as AiJobResults['reconstruct']).items;
      return (
        <>
          {items.map((it) => (
            <article key={it.id}>
              <h3>{it.title}</h3>
              <ExamItem
                stem={it.prompt}
                box={it.box}
                figure={it.figure}
                figureText={it.figureText}
                choices={it.choices}
              />
              <p>
                <MathText text={it.explanation} />
              </p>
            </article>
          ))}
          {detail.job.kind === 'batch' &&
            (output as AiJobResults['batch']).slots
              .filter((s) => s.state === 'failed')
              .map((s, i) => <p key={i}>{s.message}</p>)}
        </>
      );
    }
  }
}

interface Props {
  owner: string;
  workspaceCaseId: string | null;
  workspaceStage: HStepsStage;
  runCaseChange: <T>(id: string, op: () => Promise<T>) => Promise<T>;
  cases: StudentCase[];
  findCase: (id: string) => StudentCase | undefined;
  receive: (
    record: StudentCase,
    initial: StudentCase | undefined,
    applied?: { job: AiJobSummary; before?: StudentCase },
  ) => StudentCase;
  open: (record: StudentCase, stage: HStepsStage, revision?: RecoveredRevision) => void;
}
export function AiJobNotifications(props: Props) {
  const [jobs, setJobs] = useState<AiJobSummary[]>([]);
  const [opened, setOpened] = useState(false);
  const [selected, setSelected] = useState<AiJobDetail | null>(null);
  const [consentKey, setConsentKey] = useState<string>();
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const latest = useRef(props);
  latest.current = props;
  const alive = useRef(true);
  const attempted = useRef(new Set<string>());
  const operation = useRef(0);
  const loadSequence = useRef(0);
  const load = useCallback(async () => {
    const sequence = ++loadSequence.current;
    const rows = await listAiJobs();
    if (alive.current && sequence === loadSequence.current) {
      setJobs(rows);
      setLoadError(false);
    }
    return rows;
  }, []);
  useEffect(() => {
    alive.current = true;
    let timer: ReturnType<typeof setTimeout>;
    let generation = 0;
    async function poll() {
      const turn = ++generation;
      clearTimeout(timer);
      if (document.hidden) return;
      let delay = 45000;
      try {
        const rows = await load();
        if (rows.some((j) => j.status === 'queued' || j.status === 'running')) delay = 4000;
      } catch {
        if (alive.current) setLoadError(true);
      }
      if (alive.current && turn === generation) timer = setTimeout(poll, delay);
    }
    void poll();
    window.addEventListener(AI_JOBS_CHANGED, poll);
    window.addEventListener('focus', poll);
    document.addEventListener('visibilitychange', poll);
    return () => {
      alive.current = false;
      clearTimeout(timer);
      window.removeEventListener(AI_JOBS_CHANGED, poll);
      window.removeEventListener('focus', poll);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [load]);

  async function apply(detail: AiJobDetail, key?: string) {
    const { job } = detail;
    const p = latest.current;
    const saved = await p.runCaseChange(job.caseId, async () => {
      if (!alive.current) return;
      const initial = p.findCase(job.caseId);
      const updated = await applyJobToSavedCase(detail, p.owner, key);
      if (!alive.current) return;
      if (!updated.record) return updated;
      const merged = p.receive(updated.record, initial, {
        job,
        before: updated.state === 'applied' ? updated.before : undefined,
      });
      if (updated.state === 'applied' && !hasAppliedAiJob(merged, job))
        return { state: 'changed' as const, record: merged };
      return { ...updated, record: merged };
    });
    if (!alive.current || !saved) return;
    if (saved.state === 'applied') await markAiJobApplied(job.id);
    return saved;
  }
  useEffect(() => {
    const pending = jobs.filter(
      (j) =>
        j.caseId === props.workspaceCaseId &&
        j.stage === props.workspaceStage &&
        j.status === 'completed' &&
        !j.applied &&
        j.kind !== 'revise-item' &&
        !attempted.current.has(j.id),
    );
    let cancelled = false;
    void (async () => {
      for (const job of pending) {
        if (cancelled || attempted.current.has(job.id)) break;
        attempted.current.add(job.id);
        try {
          const detail = await getAiJob(job.id);
          if (alive.current) await apply(detail);
        } catch {
          attempted.current.delete(job.id);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [jobs, props.workspaceCaseId, props.workspaceStage]);

  async function view(job: AiJobSummary) {
    const ticket = ++operation.current;
    setBusy(true);
    setError('');
    try {
      const detail = await getAiJob(job.id);
      const record = await props.runCaseChange(job.caseId, async () => {
        const initial = props.findCase(job.caseId);
        const saved = await fetchAiCase(job.caseId, props.owner);
        if (!saved) throw new Error('사례가 삭제되었거나 열 수 없습니다.');
        if (!alive.current || ticket !== operation.current) return;
        return props.receive(saved, initial);
      });
      if (!record || !alive.current || ticket !== operation.current) return;
      const revision =
        job.kind === 'revise-item' &&
        !detail.job.applied &&
        !hasAppliedAiJob(record, detail.job) &&
        detail.result &&
        record.reflect.items.some((it) => it.id === job.targetId)
          ? { job: detail.job, result: detail.result as AiJobResults['revise-item'], nonce: Date.now() }
          : undefined;
      props.open(record, job.stage, revision || undefined);
      if (revision) {
        setOpened(false);
        setSelected(null);
      } else {
        setSelected(detail);
        const key = aiSourceKey(record, job.stage, job.kind, job.targetId);
        setConsentKey(key);
      }
      if ((detail.job.status === 'completed' || detail.job.status === 'failed') && !detail.job.read)
        await markAiJobRead(job.id);
      if (!detail.job.applied && hasAppliedAiJob(record, detail.job)) await markAiJobApplied(job.id);
    } catch (err) {
      if (alive.current) setError(err instanceof Error ? err.message : '결과를 열 수 없습니다.');
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  const selectedId = selected?.job.id;
  const selectedStatus = selected?.job.status;
  const latestStatus = jobs.find((j) => j.id === selectedId)?.status;
  useEffect(() => {
    if (
      !selectedId ||
      selectedStatus === latestStatus ||
      (latestStatus !== 'completed' && latestStatus !== 'failed')
    )
      return;
    let cancelled = false;
    void getAiJob(selectedId)
      .then((detail) => {
        if (cancelled || !alive.current) return;
        setSelected(detail);
        if (!detail.job.read) void markAiJobRead(selectedId).catch(() => {});
      })
      .catch(() => {
        if (!cancelled) setError('결과를 불러오지 못했습니다. 알림에서 다시 열어 주세요.');
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, selectedStatus, latestStatus]);
  async function confirm() {
    if (!selected || !consentKey) return;
    setBusy(true);
    try {
      const saved = await apply(selected, consentKey);
      if (!alive.current) return;
      if (saved?.state === 'applied') {
        setSelected(null);
        setOpened(false);
      } else if (saved?.state === 'changed' && saved.record) {
        setConsentKey(aiSourceKey(saved.record, selected.job.stage, selected.job.kind, selected.job.targetId));
        setError('사례가 다시 변경되었습니다. 현재 내용에 적용할지 확인해 주세요.');
      } else setError('원래 대상이 없어 적용할 수 없습니다. 결과는 여기서 볼 수 있습니다.');
    } catch (err) {
      if (alive.current) setError(err instanceof Error ? err.message : '결과를 적용하지 못했습니다.');
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  function close() {
    ++operation.current;
    setOpened(false);
    setSelected(null);
    setError('');
  }
  const unread = jobs.filter((j) => !j.read && (j.status === 'completed' || j.status === 'failed')).length;
  const actual = selected && (jobs.find((j) => j.id === selected.job.id) ?? selected.job);
  const currentCase = actual && props.findCase(actual.caseId);
  const applied = actual && (actual.applied || (currentCase && hasAppliedAiJob(currentCase, actual)));
  return (
    <>
      <button
        type="button"
        className="auth-quick-btn ai-job-bell"
        aria-haspopup="dialog"
        aria-expanded={opened}
        aria-label={`AI 알림${unread ? `, 읽지 않은 결과 ${unread}개` : ''}`}
        onClick={() => {
          setOpened(true);
          setSelected(null);
          void load().catch(() => setLoadError(true));
        }}
      >
        <Bell size={18} aria-hidden="true" />
        {unread > 0 && <b>{unread}</b>}
      </button>
      <Dialog
        isOpen={opened}
        onOpenChange={(v) => {
          if (!v) close();
        }}
        width="min(100%, 38rem)"
        maxHeight="85dvh"
        purpose="info"
      >
        <DialogHeader
          title={selected ? titles[selected.job.kind] : 'AI 알림'}
          onOpenChange={(v) => {
            if (!v) close();
          }}
        />
        <section className="ai-job-list" aria-label={selected ? 'AI 작업 결과' : '최근 AI 작업'}>
          {loadError && <p role="alert">AI 알림을 불러오지 못했습니다. 네트워크 연결을 확인해 주세요.</p>}
          {error && <p role="alert">{error}</p>}
          {selected && actual ? (
            <>
              <ResultContent detail={selected} />
              {selected.result != null &&
                actual.kind === 'revise-item' &&
                !applied &&
                currentCase?.reflect.items.some((it) => it.id === actual.targetId) && (
                  <Button label="현재 문항과 비교" isDisabled={busy} onClick={() => void view(actual)} />
                )}
              {selected.result != null &&
                actual.status === 'completed' &&
                !applied &&
                actual.kind !== 'revise-item' && (
                  <>
                    {consentKey !== actual.sourceKey && (
                      <p>요청한 뒤 원본이 바뀌었습니다. 위 결과를 현재 사례에 적용할지 확인해 주세요.</p>
                    )}
                    <Button label="현재 사례에 적용" isDisabled={busy} onClick={() => void confirm()} />
                  </>
                )}
              <Button label="알림 목록" variant="secondary" onClick={() => setSelected(null)} />
            </>
          ) : jobs.length ? (
            <ul>
              {jobs.map((job) => {
                const c = props.cases.find((entry) => entry.id === job.caseId);
                return (
                  <li key={job.id}>
                    <button type="button" disabled={busy} onClick={() => void view(job)}>
                      <strong>{titles[job.kind]}</strong> · {statuses[job.status]}
                      {!job.read && ['completed', 'failed'].includes(job.status) ? ' · 안 읽음' : ''}
                      <small>
                        {c?.studentLabel || c?.title || '학습 사례'} ·{' '}
                        {dateFormat.format(job.completedAt || job.createdAt)}
                      </small>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p>최근 7일간 받은 AI 결과가 없습니다.</p>
          )}
        </section>
      </Dialog>
    </>
  );
}
