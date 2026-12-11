import { useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowDownCircle,
  Camera,
  CheckCircle2,
  Image as ImageIcon,
  Receipt,
  RotateCw,
  ScanText,
  Scissors,
  XCircle,
} from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import type {
  CurriculumCoreData,
  DiagnosticQuestion,
  StudentCase,
  SupportLevel,
} from '../../types/domain.ts';
import { formatUnitCatalogForPrompt, getCurriculumIndex, getPrereqLevels } from '../../lib/curriculum.ts';
import { callExpressAi, callSimplerQuestionAi, PersonalKeyRequiredClientError } from '../../lib/api.ts';
import { buildOfflineExpress, ERROR_TYPES, SAMPLE_CASE_DATA } from '../../lib/offlineHsteps.ts';
import { EditableMathField } from '../EditableMathField.tsx';
import { VoiceField } from '../VoiceField.tsx';
import { mergeTranscriptIntoField } from '../../lib/voice/pcm.ts';
import { HStepsIcon } from '../HStepsIcon.tsx';
import { MathText } from '../MathText.tsx';
import type { CroppedImageResult } from '../ImageCropModal.tsx';
import { AiProgressBanner } from './AiProgressBanner.tsx';
import { StageProblemCard } from './StageProblemCard.tsx';
import {
  applyReadProblem,
  copyScanProblemToExpress,
  hasCoreProblem,
  resolveCoreProblem,
  withTeacherProblemText,
} from '../../lib/coreProblem.ts';

export function ExpressPanel({
  core,
  studentCase,
  photo,
  photoExpiresAt,
  problemPhoto,
  onPickImageFile,
  onRecropImage,
  onRemoveImage,
  onUpdateCase,
  onOpenUnitPicker,
  onIssueReceipt,
  onPersonalKeyRequired,
  onGoStage,
  onToast,
}: {
  core: CurriculumCoreData;
  studentCase: StudentCase;
  photo: CroppedImageResult | null;
  photoExpiresAt?: string | null;
  /** S's problem photo (the store's `scanPhoto`), shown above the problem when E's problem is the one taken from S. */
  problemPhoto?: CroppedImageResult | null;
  onPickImageFile: (file: File) => void;
  onRecropImage: () => void;
  onRemoveImage: () => void;
  onUpdateCase: (updater: (prev: StudentCase) => StudentCase, forCaseId?: string) => void;
  onOpenUnitPicker: () => void;
  onIssueReceipt: () => void;
  onPersonalKeyRequired: (tiers: string[], msg: string) => void;
  onGoStage: (stage: 'feedback') => void;
  onToast: (msg: string) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [simplerBusyId, setSimplerBusyId] = useState<string | null>(null);
  const [customText, setCustomText] = useState('');
  const [drag, setDrag] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);

  const { unitMap } = getCurriculumIndex(core);
  const curUnit = studentCase.unitId ? unitMap.get(studentCase.unitId) : null;
  const voiceUnit = curUnit ? `${curUnit.gradeLabel} ${curUnit.name}` : undefined;

  /* Voice transcripts merge into the latest state: the teacher may have typed while the recording was transcribed. */
  const appendMemoFromVoice = (transcript: string) =>
    onUpdateCase((prev) => ({
      ...prev,
      express: { ...prev.express, memo: mergeTranscriptIntoField(prev.express.memo || '', transcript, true) },
    }));
  const setStudentAnswerFromVoice = (transcript: string) =>
    onUpdateCase((prev) => ({
      ...prev,
      express: {
        ...prev.express,
        result: prev.express.result ? { ...prev.express.result, studentAnswer: transcript.trim() } : null,
      },
    }));
  const appendQuestionResponseFromVoice = (qid: string, transcript: string) =>
    onUpdateCase((prev) => ({
      ...prev,
      express: {
        ...prev.express,
        result: prev.express.result
          ? {
              ...prev.express.result,
              questions: prev.express.result.questions.map((x) =>
                x.id === qid
                  ? {
                      ...x,
                      studentResponse: mergeTranscriptIntoField(x.studentResponse || '', transcript, false),
                      responseUpdatedAt: new Date().toISOString(),
                    }
                  : x,
              ),
            }
          : null,
      },
    }));
  const ex = studentCase.express;
  // The uploaded photo E's problem came from, shown as it is above what AI read: S's problem photo when the
  // problem is S's (「Scan 핵심 문제 가져오기」), the solution photo when AI read the problem from it.
  const problemSource = ((): { photo: CroppedImageResult; alt: string; note: string } | null => {
    const mine = ex.problem.replace(/\s+/g, ' ').trim();
    if (!mine) return null;
    if (mine === (studentCase.scan.problem || '').replace(/\s+/g, ' ').trim()) {
      return problemPhoto ? { photo: problemPhoto, alt: '핵심 문제 사진', note: 'S 단계에서 올린 사진' } : null;
    }
    return ex.problemOrigin === 'ai' && photo ? { photo, alt: '학생 풀이 사진', note: '이 풀이 사진에서 문제를 읽었어요' } : null;
  })();

  const summarizeScanSignals = () => {
    if (!studentCase.scan.result) return '';
    return studentCase.scan.result.questions
      .map((q) => {
        const mk = studentCase.scan.marks[q.id];
        if (!mk && !q.studentResponse) return '';
        const sym = mk === 'o' ? '○' : mk === 's' ? '△' : mk === 'x' ? '✕' : '-';
        return `[${sym}] ${q.text}${q.studentResponse ? ` | 학생답: "${q.studentResponse}" (${q.supportLevel || '미선택'})` : ''}`;
      })
      .filter(Boolean)
      .join(' / ');
  };

  const runExpressAi = async (fromFixedText: boolean) => {
    if (!curUnit) {
      onToast('먼저 단원을 선택해 주세요.');
      onOpenUnitPicker();
      return;
    }
    const fixed = fromFixedText ? (ex.result?.transcript || '').trim() : '';
    if (fromFixedText && !fixed) {
      onToast('손글씨 전사 칸이 비어 있습니다.');
      return;
    }
    if (!fromFixedText && !photo && !ex.memo.trim()) {
      onToast('학생 풀이 사진이나 면담 메모를 먼저 넣어 주세요.');
      return;
    }
    const targetCaseId = studentCase.id;
    setLoading(true);
    setError(null);
    try {
      const cat = formatUnitCatalogForPrompt(core, curUnit.id);
      const { result, meta } = await callExpressAi({
        unitLabel: `${curUnit.gradeLabel} ${curUnit.name}`,
        unitId: curUnit.id,
        standardsText: cat.standardsText,
        problem: resolveCoreProblem(studentCase, 'express').text,
        memo: ex.memo.trim(),
        fixedTranscript: fixed || undefined,
        scanSummary: summarizeScanSignals() || undefined,
        prereqCatalog: cat.prereqCatalog,
        image: !fromFixedText && photo ? { base64: photo.base64, mimeType: photo.mimeType } : null,
      });
      // No problem yet anywhere: the one AI read from the solution photo becomes E's (src/lib/coreProblem.ts).
      onUpdateCase((prev) => applyReadProblem({
        ...prev,
        sourceConfirmed: fromFixedText ? true : prev.sourceConfirmed,
        staleStages: prev.feedback.result
          ? Array.from(new Set([...prev.staleStages, 'feedback' as const]))
          : prev.staleStages,
        express: {
          ...prev.express,
          result,
          manualMode: false,
          selectedIds: result.questions.slice(0, 3).map((q) => q.id),
          includeBasicItem: false,
        },
      }, 'express', result.sourceProblem), targetCaseId);
      onToast(`풀이 진단 완료 (Tier ${meta.tier} · ${meta.model})`);
      if (result.sourceProblem?.figureNote) onToast(result.sourceProblem.figureNote);
    } catch (err) {
      if (err instanceof PersonalKeyRequiredClientError) {
        onPersonalKeyRequired(err.tiersAttempted, err.message);
      } else {
        setError(err instanceof Error ? err.message : '풀이 분석 중 오류가 발생했습니다.');
      }
    } finally {
      setLoading(false);
    }
  };

  const runManual = () => {
    if (!curUnit) {
      onToast('먼저 단원을 선택해 주세요.');
      onOpenUnitPicker();
      return;
    }
    const result = buildOfflineExpress(core, curUnit.id);
    onUpdateCase((prev) => ({
      ...prev,
      express: {
        ...prev.express,
        result,
        manualMode: true,
        selectedIds: result.questions.slice(0, 3).map((q) => q.id),
      },
    }));
    onToast('직접 선택 모드를 열었습니다.');
  };

  const loadSample = () => {
    const unit = unitMap.get(SAMPLE_CASE_DATA.unitId);
    onUpdateCase((prev) => ({
      ...prev,
      unitId: SAMPLE_CASE_DATA.unitId,
      schoolLevel: unit?.schoolLevel || 'middle',
      standardIds: unit?.standardIds || [],
      express: {
        ...prev.express,
        problem: SAMPLE_CASE_DATA.problem,
        memo: SAMPLE_CASE_DATA.memo,
        result: JSON.parse(JSON.stringify(SAMPLE_CASE_DATA.express)),
        selectedIds: SAMPLE_CASE_DATA.express.questions.map((q) => q.id),
        manualMode: false,
      },
    }));
    onToast('체험용 Express 풀이 진단 예시를 불러왔습니다.');
  };

  const handleSimpler = async (q: DiagnosticQuestion) => {
    if (!curUnit) return;
    const targetCaseId = studentCase.id;
    setSimplerBusyId(q.id);
    try {
      const cat = formatUnitCatalogForPrompt(core, curUnit.id);
      const { question, meta } = await callSimplerQuestionAi({
        unitLabel: `${curUnit.gradeLabel} ${curUnit.name}`,
        originalQuestion: q.text,
        studentResponse: q.studentResponse || ex.memo || '막힘',
        prereqCatalog: cat.prereqCatalog,
        depth: (q.simplerDepth || 0) + 1,
        parentQuestionId: q.id,
      });
      onUpdateCase((prev) => {
        if (!prev.express.result) return prev;
        const idx = prev.express.result.questions.findIndex((x) => x.id === q.id);
        if (idx < 0) return prev;
        const nextQs = [...prev.express.result.questions];
        nextQs.splice(idx + 1, 0, question);
        return {
          ...prev,
          express: {
            ...prev.express,
            result: { ...prev.express.result, questions: nextQs },
            selectedIds: [...prev.express.selectedIds, question.id],
          },
        };
      }, targetCaseId);
      onToast(`한 단계 쉬운 질문을 추가했습니다 (Tier ${meta.tier}).`);
    } catch (err) {
      if (err instanceof PersonalKeyRequiredClientError) {
        onPersonalKeyRequired(err.tiersAttempted, err.message);
      } else {
        const simplerQ: DiagnosticQuestion = {
          id: `q_ex_simpler_${Date.now()}`,
          unitId: q.unitId,
          kind: '한 단계 쉬운 질문',
          text: q.ifStuck || '더 작은 수로 먼저 식을 세워 볼까요?',
          purpose: '오프라인 기초 사다리 질문',
          answer: '',
          supportLevel: 'unselected',
          parentQuestionId: q.id,
          simplerDepth: (q.simplerDepth || 0) + 1,
        };
        onUpdateCase((prev) => {
          if (!prev.express.result) return prev;
          const idx = prev.express.result.questions.findIndex((x) => x.id === q.id);
          if (idx < 0) return prev;
          const nextQs = [...prev.express.result.questions];
          nextQs.splice(idx + 1, 0, simplerQ);
          return {
            ...prev,
            express: {
              ...prev.express,
              result: { ...prev.express.result, questions: nextQs },
              selectedIds: [...prev.express.selectedIds, simplerQ.id],
            },
          };
        }, targetCaseId);
        onToast('오프라인 기초 사다리 질문을 추가했습니다.');
      }
    } finally {
      setSimplerBusyId(null);
    }
  };

  const chainUnitIds = curUnit
    ? Array.from(new Set([curUnit.id, ...getPrereqLevels(unitMap, curUnit.id, 3).flat()]))
    : [];

  return (
    <div
      onPaste={(e) => {
        const item = Array.from(e.clipboardData?.items || []).find(
          (i) => i.kind === 'file' && i.type.startsWith('image/'),
        );
        if (!item) return;
        e.preventDefault();
        const file = item.getAsFile();
        if (file) onPickImageFile(file);
      }}
    >
      <div className="stage-banner">
        <HStepsIcon stage="express" size={48} className="stage-banner-hsteps-icon" />
        <div>
          <h2>E · 사고 드러내기 (Express)</h2>
          <p>
            학생 풀이를 올리면 원응답 인용 근거와 함께 왜 틀렸는지, 전에 무엇을 배웠는지, 무엇을 보완할지 정리합니다.
          </p>
          <div className="row" style={{ gap: 6 }}>
            <span className="meta-tag">전사 확인과 오류 채택은 교사가 결정</span>
            <span className="meta-tag muted">풀이 사진은 설정 기간(7~30일) 후 자동 삭제</span>
          </div>
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <h3><span className="step-num">1</span>문제 <span className="hint">(선택)</span></h3>
          <div className="field-label">학생이 푼 문제</div>
          <EditableMathField
            id="express-problem-input"
            label="학생이 푼 문제"
            value={ex.problem}
            onChange={(next) => onUpdateCase((prev) => withTeacherProblemText(prev, 'express', next))}
            placeholder="학생이 푼 문제를 적거나 Scan 단계에서 가져오세요. 비워 두면 풀이 사진에서 문제도 읽어요."
            rows={3}
            editLabel={ex.problem.trim() ? '수정' : '입력'}
          />
          <StageProblemCard
            slot="express"
            studentCase={studentCase}
            onUpdateCase={onUpdateCase}
            onToast={onToast}
            photo={problemSource?.photo}
            photoAlt={problemSource?.alt}
            photoNote={problemSource?.note}
          />
          <div className="row" style={{ marginTop: 10 }}>
            <Button
              label="Scan 핵심 문제 가져오기"
              variant="secondary"
              size="lg"
              icon={<ArrowDown size={15} />}
              onClick={() => {
                if (!hasCoreProblem(resolveCoreProblem(studentCase, 'scan'))) {
                  onToast('Scan 단계에 핵심 문제가 없습니다.');
                  return;
                }
                onUpdateCase((prev) => copyScanProblemToExpress(prev));
                onToast('Scan의 핵심 문제(그림 포함)를 가져왔습니다.');
              }}
            />
          </div>
        </div>

        <div className="card">
          <h3><span className="step-num">2</span>학생 풀이 사진</h3>
          <div
            className={`paste-zone desktop-only ${drag ? 'drag' : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDrag(true);
            }}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDrag(false);
              const f = Array.from(e.dataTransfer.files || []).find((x) => x.type.startsWith('image/'));
              if (f) onPickImageFile(f);
            }}
          >
            여기를 클릭하고 Ctrl+V (Cmd+V)로 캡처 풀이를 붙여넣거나 사진 파일을 끌어다 놓으세요.
          </div>

          {photo && (
            <div className="photo-thumb">
              <img src={photo.url} alt="첨부한 학생 풀이" />
              <div className="photo-thumb-acts">
                <Button label="다시 자르기" variant="secondary" size="lg" icon={<Scissors size={14} />} onClick={onRecropImage} />
                <Button label="즉시 삭제" variant="destructive" size="lg" onClick={onRemoveImage} />
              </div>
            </div>
          )}

          <div className="row photo-capture-actions">
            <input
              ref={cameraInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) onPickImageFile(f);
                e.target.value = '';
              }}
            />
            <input
              ref={galleryInputRef}
              type="file"
              accept="image/*"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) onPickImageFile(f);
                e.target.value = '';
              }}
            />
            <Button
              label="풀이 촬영"
              variant="secondary"
              size="lg"
              icon={<Camera size={16} />}
              onClick={() => cameraInputRef.current?.click()}
            />
            <Button
              label="사진 선택"
              variant="secondary"
              size="lg"
              icon={<ImageIcon size={16} />}
              onClick={() => galleryInputRef.current?.click()}
            />
          </div>
          <p className="hint photo-capture-hint">
            학생 실명이 보이지 않게 촬영해 주세요.
            {photoExpiresAt ? ` (단기 보관 만료 예정: ${new Date(photoExpiresAt).toLocaleDateString('ko-KR')})` : ''}
          </p>
        </div>
      </div>

      <div className="card">
        <h3><span className="step-num">3</span>면담·관찰 메모 <span className="hint">(선택)</span></h3>
        <label htmlFor="express-memo-input" className="field-label">학생 설명 또는 교사 관찰 메모</label>
        <VoiceField
          fieldLabel="학생 설명 또는 교사 관찰 메모"
          align="start"
          getContext={() => ({ question: ex.problem || undefined, unit: voiceUnit })}
          onTranscript={(text) => appendMemoFromVoice(text)}
        >
          <textarea
            id="express-memo-input"
            value={ex.memo}
            onChange={(e) =>
              onUpdateCase((prev) => ({ ...prev, express: { ...prev.express, memo: e.target.value } }))
            }
            placeholder="예: 역수를 어디에 취하는지 물었더니 '앞에 있는 걸 뒤집는다'고 말함"
            rows={2}
          />
        </VoiceField>
      </div>

      <div className="row hsteps-action-row">
        <Button
          label={loading ? '손글씨 읽고 근거 찾는 중' : '풀이 분석하기 (AI)'}
          variant="primary"
          size="lg"
          icon={<ScanText size={16} />}
          isLoading={loading}
          onClick={() => runExpressAi(false)}
        />
        <Button label="AI 없이 직접 고르기" variant="secondary" size="lg" isDisabled={loading} onClick={runManual} />
        <Button label="예시 불러오기" variant="ghost" size="lg" isDisabled={loading} onClick={loadSample} />
      </div>

      <AiProgressBanner
        active={loading}
        feature="express"
        title="AI가 학생 풀이를 분석 중입니다..."
        stageHint="손글씨·풀이 사진 전사, 원응답 인용 근거, 오개념 진단과 3대 질문을 정리하고 있습니다. (보통 25~60초, 최대 약 3분 30초)"
      />

      {error && (
        <div className="hsteps-banner-wrap">
          <Banner
            status="error"
            title="분석 오류"
            description={error}
            collapsible={false}
          >
            <HStack gap={2} wrap="wrap" className="hsteps-banner-actions">
              <Button label="다시 시도" variant="primary" size="md" isDisabled={loading} onClick={() => runExpressAi(false)} />
              <Button label="AI 없이 직접 고르기" variant="secondary" size="md" isDisabled={loading} onClick={runManual} />
            </HStack>
          </Banner>
        </div>
      )}

      {!ex.result ? (
        <div className="card">
          <EmptyState
            title="아직 분석된 풀이가 없습니다"
            description="학생 풀이 사진이나 면담 메모를 넣고 풀이 분석하기를 눌러 보세요."
            isCompact
            actions={<Button label="중1 예시 불러오기" variant="secondary" size="lg" onClick={loadSample} />}
          />
        </div>
      ) : (
        <>
          <div className="grid-2">
            <div className="card">
              <h3><span className="step-num">4</span>{ex.manualMode ? '선생님 진단' : '전사 원문과 근거 진단'}</h3>
              {!ex.manualMode && (
                <div style={{ marginBottom: 16 }}>
                  <div className="row express-transcript-head">
                    <label htmlFor="express-transcript-input" className="field-label express-transcript-label">
                      손글씨 인식 원문
                    </label>
                    <label
                      className="checkbox-label-hit"
                      style={{ color: ex.result.transcriptConfirmed ? 'var(--ok)' : 'var(--warn)' }}
                    >
                      <input
                        type="checkbox"
                        checked={Boolean(ex.result.transcriptConfirmed)}
                        onChange={(e) =>
                          onUpdateCase((prev) => ({
                            ...prev,
                            sourceConfirmed: e.target.checked,
                            express: {
                              ...prev.express,
                              result: prev.express.result
                                ? { ...prev.express.result, transcriptConfirmed: e.target.checked }
                                : null,
                            },
                          }))
                        }
                      />
                      <span>실제 학생 풀이와 대조 확인함</span>
                    </label>
                  </div>
                  <EditableMathField
                    id="express-transcript-input"
                    label="손글씨 인식 원문"
                    editLabel="원문 수정"
                    rows={4}
                    monospace
                    value={ex.result.transcript}
                    onChange={(next) =>
                      onUpdateCase((prev) => ({
                        ...prev,
                        express: {
                          ...prev.express,
                          result: prev.express.result
                            ? { ...prev.express.result, transcript: next, transcriptConfirmed: false }
                            : null,
                        },
                      }))
                    }
                    placeholder="인식된 학생 풀이 원문이 여기에 표시됩니다."
                  />
                  <div style={{ marginTop: 10 }}>
                    <Button
                      label="고친 원문으로 다시 진단"
                      variant="secondary"
                      size="lg"
                      icon={<RotateCw size={14} />}
                      isLoading={loading}
                      onClick={() => runExpressAi(true)}
                    />
                  </div>
                </div>
              )}

              {ex.result.understandingEvidence.length > 0 && (
                <div style={{ marginBottom: 16 }}>
                  <div className="field-label" style={{ color: 'var(--accent)' }}>관찰된 이해의 근거</div>
                  {ex.result.understandingEvidence.map((ev, i) => (
                    <div key={i} className="evidence-quote">
                      <Badge label={`${ev.segmentId} · 이해 근거`} variant="success" />
                      <blockquote>
                        <MathText text={ev.quote} />
                      </blockquote>
                      {ev.interpretation && (
                        <div>
                          <MathText text={ev.interpretation} />
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {ex.result.errorObservations.length > 0 && (
                <div style={{ marginBottom: 16 }}>
                  <div className="field-label" style={{ color: 'var(--danger)' }}>AI 오류 관찰 제안 (교사 확인 필요)</div>
                  {ex.result.errorObservations.map((obs, i) => (
                    <div key={i} className="evidence-quote err">
                      <div className="row evidence-obs-head">
                        <Badge
                          label={
                            <>
                              {obs.segmentId} · <MathText text={obs.label} />
                            </>
                          }
                          variant="error"
                        />
                        <div className="row evidence-obs-actions">
                          <button
                            type="button"
                            className={`chip-toggle ${obs.teacherDecision === 'accepted' ? 'status-ok' : ''}`}
                            aria-pressed={obs.teacherDecision === 'accepted'}
                            onClick={() =>
                              onUpdateCase((prev) => ({
                                ...prev,
                                express: {
                                  ...prev.express,
                                  result: prev.express.result
                                    ? {
                                        ...prev.express.result,
                                        errorObservations: prev.express.result.errorObservations.map((o, oi) =>
                                          oi === i ? { ...o, teacherDecision: 'accepted' } : o,
                                        ),
                                      }
                                    : null,
                                },
                              }))
                            }
                          >
                            <CheckCircle2 size={15} aria-hidden="true" /> 채택
                          </button>
                          <button
                            type="button"
                            className={`chip-toggle ${obs.teacherDecision === 'rejected' ? 'status-danger' : ''}`}
                            aria-pressed={obs.teacherDecision === 'rejected'}
                            onClick={() =>
                              onUpdateCase((prev) => ({
                                ...prev,
                                express: {
                                  ...prev.express,
                                  result: prev.express.result
                                    ? {
                                        ...prev.express.result,
                                        errorObservations: prev.express.result.errorObservations.map((o, oi) =>
                                          oi === i ? { ...o, teacherDecision: 'rejected' } : o,
                                        ),
                                      }
                                    : null,
                                },
                              }))
                            }
                          >
                            <XCircle size={15} aria-hidden="true" /> 보류·기각
                          </button>
                        </div>
                      </div>
                      <blockquote>
                        <MathText text={obs.quote} />
                      </blockquote>
                      <div>
                        <MathText text={obs.reason} />
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div>
                  <div className="field-label">풀이 결과</div>
                  <div className="row" style={{ gap: 8 }}>
                    {(['정답', '부분 정답', '오답'] as const).map((k) => {
                      const activeClass =
                        ex.result?.result === k
                          ? k === '정답'
                            ? 'status-ok'
                            : k === '부분 정답'
                              ? 'status-warn'
                              : 'status-danger'
                          : '';
                      return (
                        <button
                          key={k}
                          type="button"
                          className={`chip-toggle ${activeClass}`}
                          aria-pressed={ex.result?.result === k}
                          onClick={() =>
                            onUpdateCase((prev) => ({
                              ...prev,
                              express: {
                                ...prev.express,
                                result: prev.express.result ? { ...prev.express.result, result: k } : null,
                              },
                            }))
                          }
                        >
                          {k}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="grid-2" style={{ gap: 10 }}>
                  <div>
                    <label
                      htmlFor="express-student-answer"
                      className="field-label"
                      style={{ color: ex.result.result === '정답' ? 'var(--ok)' : 'var(--danger)' }}
                    >
                      학생 답
                    </label>
                    <VoiceField
                      fieldLabel="학생 답"
                      mode="answer"
                      getContext={() => ({ question: ex.problem || undefined, unit: voiceUnit })}
                      onTranscript={(text) => setStudentAnswerFromVoice(text)}
                    >
                      <EditableMathField
                        id="express-student-answer"
                        label="학생 답"
                        multiline={false}
                        compact
                        value={ex.result.studentAnswer}
                        onChange={(next) =>
                          onUpdateCase((prev) => ({
                            ...prev,
                            express: {
                              ...prev.express,
                              result: prev.express.result ? { ...prev.express.result, studentAnswer: next } : null,
                            },
                          }))
                        }
                        placeholder="학생 답"
                      />
                    </VoiceField>
                  </div>
                  <div>
                    <label htmlFor="express-correct-answer" className="field-label" style={{ color: 'var(--ok)' }}>
                      정답 (교사 검산 필수)
                    </label>
                    <EditableMathField
                      id="express-correct-answer"
                      label="정답 (교사 검산 필수)"
                      multiline={false}
                      compact
                      value={ex.result.correctAnswer}
                      onChange={(next) =>
                        onUpdateCase((prev) => ({
                          ...prev,
                          express: {
                            ...prev.express,
                            result: prev.express.result ? { ...prev.express.result, correctAnswer: next } : null,
                          },
                        }))
                      }
                      placeholder="정답"
                    />
                  </div>
                </div>

                <div>
                  <div className="field-label">오류 유형</div>
                  <div className="row" style={{ gap: 8 }}>
                    {Object.keys(ERROR_TYPES).map((et) => (
                      <button
                        key={et}
                        type="button"
                        className={`chip-toggle ${ex.result?.errorType === et ? 'active' : ''}`}
                        aria-pressed={ex.result?.errorType === et}
                        onClick={() =>
                          onUpdateCase((prev) => ({
                            ...prev,
                            express: {
                              ...prev.express,
                              result: prev.express.result ? { ...prev.express.result, errorType: et } : null,
                            },
                          }))
                        }
                      >
                        {et}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label htmlFor="express-diagnosis" className="field-label">1. 왜 틀렸지? (관찰 가설)</label>
                  <EditableMathField
                    id="express-diagnosis"
                    label="1. 왜 틀렸지? (관찰 가설)"
                    rows={2}
                    value={ex.result.diagnosis}
                    onChange={(next) =>
                      onUpdateCase((prev) => ({
                        ...prev,
                        express: {
                          ...prev.express,
                          result: prev.express.result ? { ...prev.express.result, diagnosis: next } : null,
                        },
                      }))
                    }
                    placeholder="관찰된 오류 가설을 입력하세요."
                  />
                </div>

                <div>
                  <label htmlFor="express-root-unit" className="field-label">2. 전에 무엇을 배웠지? (뿌리 단원)</label>
                  <select
                    id="express-root-unit"
                    value={ex.result.rootUnitId || ''}
                    onChange={(e) =>
                      onUpdateCase((prev) => ({
                        ...prev,
                        express: {
                          ...prev.express,
                          result: prev.express.result
                            ? { ...prev.express.result, rootUnitId: e.target.value || null }
                            : null,
                        },
                      }))
                    }
                  >
                    <option value="">선택</option>
                    {chainUnitIds.map((uid) => {
                      const u = unitMap.get(uid);
                      return u ? (
                        <option key={uid} value={uid}>
                          {u.gradeLabel} {u.name}
                        </option>
                      ) : null;
                    })}
                  </select>
                  {ex.result.rootConcept && (
                    <div className="hint" style={{ marginTop: 4 }}>
                      <MathText text={ex.result.rootConcept} />
                    </div>
                  )}
                </div>

                <div>
                  <label htmlFor="express-remedy" className="field-label">3. 무엇을 보완할까?</label>
                  <EditableMathField
                    id="express-remedy"
                    label="3. 무엇을 보완할까?"
                    multiline={false}
                    compact
                    value={ex.result.remedy}
                    onChange={(next) =>
                      onUpdateCase((prev) => ({
                        ...prev,
                        express: {
                          ...prev.express,
                          result: prev.express.result ? { ...prev.express.result, remedy: next } : null,
                        },
                      }))
                    }
                    placeholder="보완할 학습 내용을 입력하세요."
                  />
                </div>
              </div>
            </div>

            <div className="card">
              <h3><span className="step-num">5</span>학생에게 던질 질문</h3>
              <label htmlFor="express-student-analysis" className="field-label">
                영수증 한마디 <span className="hint">(학생 열람용 · 정답 미노출)</span>
              </label>
              <div style={{ marginBottom: 14 }}>
                <EditableMathField
                  id="express-student-analysis"
                  label="영수증 한마디"
                  rows={2}
                  value={ex.result.analysis}
                  onChange={(next) =>
                    onUpdateCase((prev) => ({
                      ...prev,
                      express: {
                        ...prev.express,
                        result: prev.express.result ? { ...prev.express.result, analysis: next } : null,
                      },
                    }))
                  }
                  placeholder="학생 영수증 상단에 표시할 안내 문구"
                />
              </div>

              {ex.result.questions.map((q, qIdx) => {
                const checked = ex.selectedIds.includes(q.id);
                const qu = q.unitId ? unitMap.get(q.unitId) : null;
                return (
                  <div key={q.id} className={`q-card ${checked ? '' : 'off'} ${q.simplerDepth ? 'simpler' : ''}`}>
                    <div className="q-head">
                      <label className="checkbox-hit" title="영수증에 질문 포함">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) =>
                            onUpdateCase((prev) => ({
                              ...prev,
                              express: {
                                ...prev.express,
                                selectedIds: e.target.checked
                                  ? [...new Set([...prev.express.selectedIds, q.id])]
                                  : prev.express.selectedIds.filter((id) => id !== q.id),
                              },
                            }))
                          }
                          aria-label={`질문 ${qIdx + 1} 영수증에 포함`}
                        />
                      </label>
                      <span className="meta-tag">{q.kind}</span>
                      {qu && <span className="meta-tag muted">{qu.shortGrade} {qu.name}</span>}
                    </div>
                    <EditableMathField
                      label={`질문 ${qIdx + 1} 내용`}
                      rows={2}
                      value={q.text}
                      onChange={(next) =>
                        onUpdateCase((prev) => ({
                          ...prev,
                          express: {
                            ...prev.express,
                            result: prev.express.result
                              ? {
                                  ...prev.express.result,
                                  questions: prev.express.result.questions.map((x) =>
                                    x.id === q.id ? { ...x, text: next } : x,
                                  ),
                                }
                              : null,
                          },
                        }))
                      }
                      placeholder="학생에게 던질 질문을 입력하세요."
                    />
                    <div className="q-guide">
                      {q.purpose && (
                        <div>
                          <strong>의도:</strong> <MathText text={q.purpose} />
                        </div>
                      )}
                      {q.answer && (
                        <div>
                          <strong>예상 답:</strong> <MathText text={q.answer} />
                        </div>
                      )}
                    </div>
                    <div className="q-response-box">
                      <div className="q-response-grid">
                        <VoiceField
                          fieldLabel={`질문 ${qIdx + 1} 학생 새 응답`}
                          getContext={() => ({ question: q.text, unit: voiceUnit })}
                          onTranscript={(text) => appendQuestionResponseFromVoice(q.id, text)}
                        >
                          <input
                            type="text"
                            aria-label={`질문 ${qIdx + 1} 학생 새 응답`}
                            value={q.studentResponse || ''}
                            onChange={(e) =>
                              onUpdateCase((prev) => ({
                                ...prev,
                                express: {
                                  ...prev.express,
                                  result: prev.express.result
                                    ? {
                                        ...prev.express.result,
                                        questions: prev.express.result.questions.map((x) =>
                                          x.id === q.id
                                            ? {
                                                ...x,
                                                studentResponse: e.target.value,
                                                responseUpdatedAt: new Date().toISOString(),
                                              }
                                            : x,
                                        ),
                                      }
                                    : null,
                                },
                              }))
                            }
                            placeholder="질문 후 학생의 새 응답 기록"
                          />
                        </VoiceField>
                        <select
                          aria-label={`질문 ${qIdx + 1} 도움 조건`}
                          value={q.supportLevel || 'unselected'}
                          onChange={(e) =>
                            onUpdateCase((prev) => ({
                              ...prev,
                              express: {
                                ...prev.express,
                                result: prev.express.result
                                  ? {
                                      ...prev.express.result,
                                      questions: prev.express.result.questions.map((x) =>
                                        x.id === q.id ? { ...x, supportLevel: e.target.value as SupportLevel } : x,
                                      ),
                                    }
                                  : null,
                              },
                            }))
                          }
                        >
                          <option value="unselected">도움 조건 선택</option>
                          <option value="independent">도움 없이 응답</option>
                          <option value="hint">힌트 후 응답</option>
                          <option value="worked_example">예시 참고 후 응답</option>
                          <option value="not_attempted">미시도</option>
                        </select>
                      </div>
                      <div className="row" style={{ justifyContent: 'flex-end' }}>
                        <Button
                          label={simplerBusyId === q.id ? '분석 중...' : '막혔을 때 한 단계 쉬운 질문'}
                          variant="ghost"
                          size="lg"
                          icon={<ArrowDownCircle size={15} />}
                          isLoading={simplerBusyId === q.id}
                          isDisabled={(q.simplerDepth || 0) >= 2}
                          onClick={() => handleSimpler(q)}
                        />
                      </div>
                    </div>
                  </div>
                );
              })}

              {ex.result.basicItem?.text && (
                <div className={`q-card ${ex.includeBasicItem ? '' : 'off'}`}>
                  <div className="q-head">
                    <label className="checkbox-hit" title="기초학력 확인 문항 포함">
                      <input
                        type="checkbox"
                        checked={ex.includeBasicItem}
                        onChange={(e) =>
                          onUpdateCase((prev) => ({
                            ...prev,
                            express: { ...prev.express, includeBasicItem: e.target.checked },
                          }))
                        }
                        aria-label="기초학력 확인 문항 영수증에 포함"
                      />
                    </label>
                    <Badge label="기초학력 확인 문항" variant="success" />
                  </div>
                  <div style={{ fontWeight: 650 }}><MathText text={ex.result.basicItem.text} /></div>
                  <div className="hint" style={{ marginTop: 4 }}>
                    답: <MathText text={ex.result.basicItem.answer} />
                  </div>
                </div>
              )}

              {ex.customQuestions.map((cq, ci) => (
                <div key={ci} className="q-card">
                  <div className="q-head">
                    <span className="meta-tag muted">교사 질문</span>
                    <div style={{ marginLeft: 'auto' }}>
                      <Button
                        label="삭제"
                        variant="ghost"
                        size="lg"
                        onClick={() =>
                          onUpdateCase((prev) => ({
                            ...prev,
                            express: {
                              ...prev.express,
                              customQuestions: prev.express.customQuestions.filter((_, i) => i !== ci),
                            },
                          }))
                        }
                      />
                    </div>
                  </div>
                  <div style={{ fontWeight: 650 }}>
                    <MathText text={cq} />
                  </div>
                </div>
              ))}

              <div className="row hsteps-inline-add">
                <input
                  type="text"
                  aria-label="교사 질문 직접 추가"
                  value={customText}
                  onChange={(e) => setCustomText(e.target.value)}
                  placeholder="풀이를 보고 선생님 질문 추가"
                  className="hsteps-inline-add-input"
                />
                <Button
                  label="추가"
                  variant="secondary"
                  size="lg"
                  onClick={() => {
                    if (!customText.trim()) return;
                    onUpdateCase((prev) => ({
                      ...prev,
                      express: { ...prev.express, customQuestions: [...prev.express.customQuestions, customText.trim()] },
                    }));
                    setCustomText('');
                  }}
                />
              </div>
            </div>
          </div>

          <div className="row hsteps-footer-actions">
            <Button
              label="Express 질문 영수증 발급 (PNG · QR)"
              variant="primary"
              size="lg"
              icon={<Receipt size={16} />}
              onClick={onIssueReceipt}
            />
            <Button
              label="다음 단계: 맞춤 피드백 (P)"
              variant="secondary"
              size="lg"
              onClick={() => onGoStage('feedback')}
            />
          </div>
        </>
      )}
    </div>
  );
}
