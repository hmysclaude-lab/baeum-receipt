import { useRef, useState } from 'react';
import { ArrowDownCircle, Camera, Compass, ExternalLink, Image as ImageIcon, Receipt, Scissors } from 'lucide-react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import type {
  CurriculumCoreData,
  DiagnosticQuestion,
  ScanMark,
  StudentCase,
  SupportLevel,
} from '../../types/domain.ts';
import { formatUnitCatalogForPrompt, getCurriculumIndex } from '../../lib/curriculum.ts';
import { callScanAi, callSimplerQuestionAi, PersonalKeyRequiredClientError } from '../../lib/api.ts';
import { buildOfflineScan, SAMPLE_CASE_DATA } from '../../lib/offlineHsteps.ts';
import { isCommitEnter } from '../../lib/variant.ts';
import {
  DEFAULT_TEACHING_LINK_URL,
  sanitizeTeachingLinkLabel,
  sanitizeTeachingLinkUrl,
} from '../../lib/modelCatalog.ts';
import { EditableMathField } from '../EditableMathField.tsx';
import { VoiceField } from '../VoiceField.tsx';
import { mergeTranscriptIntoField } from '../../lib/voice/pcm.ts';
import { HStepsIcon } from '../HStepsIcon.tsx';
import { MathText } from '../MathText.tsx';
import type { CroppedImageResult } from '../ImageCropModal.tsx';
import { AiProgressBanner } from './AiProgressBanner.tsx';
import { StageProblemCard } from './StageProblemCard.tsx';
import { applyReadProblem, withTeacherProblemText } from '../../lib/coreProblem.ts';

const SUPPORT_OPTIONS: Array<{ value: SupportLevel; label: string }> = [
  { value: 'unselected', label: '도움 조건 선택' },
  { value: 'independent', label: '도움 없이 독립 수행' },
  { value: 'hint', label: '힌트·질문 후 수행' },
  { value: 'worked_example', label: '풀이 예시 참고 후 수행' },
  { value: 'not_attempted', label: '미시도 / 무응답' },
];

export function ScanPanel({
  core,
  studentCase,
  photo,
  teachingLinkUrl,
  teachingLinkLabel,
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
  teachingLinkUrl?: string;
  teachingLinkLabel?: string;
  onPickImageFile: (file: File) => void;
  onRecropImage: () => void;
  onRemoveImage: () => void;
  onUpdateCase: (updater: (prev: StudentCase) => StudentCase, forCaseId?: string) => void;
  onOpenUnitPicker: () => void;
  onIssueReceipt: () => void;
  onPersonalKeyRequired: (tiers: string[], msg: string) => void;
  onGoStage: (stage: 'express') => void;
  onToast: (msg: string) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [simplerBusyId, setSimplerBusyId] = useState<string | null>(null);
  const [customText, setCustomText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);

  const { unitMap } = getCurriculumIndex(core);
  const curUnit = studentCase.unitId ? unitMap.get(studentCase.unitId) : null;
  const scan = studentCase.scan;
  const safeTeachingUrl = sanitizeTeachingLinkUrl(teachingLinkUrl) ?? DEFAULT_TEACHING_LINK_URL;
  const safeTeachingLabel = sanitizeTeachingLinkLabel(teachingLinkLabel);

  const runScanAi = async () => {
    if (!curUnit) {
      onToast('먼저 단원을 선택해 주세요.');
      onOpenUnitPicker();
      return;
    }
    if (!scan.problem.trim() && !photo) {
      onToast('핵심 문제를 적거나 문제 사진을 넣어 주세요.');
      return;
    }
    const targetCaseId = studentCase.id;
    setLoading(true);
    setError(null);
    try {
      const cat = formatUnitCatalogForPrompt(core, curUnit.id);
      const { result, meta } = await callScanAi({
        unitLabel: `${curUnit.gradeLabel} ${curUnit.name}`,
        unitId: curUnit.id,
        standardsText: cat.standardsText,
        problem: scan.problem.trim(),
        prereqCatalog: cat.prereqCatalog,
        bankReference: cat.bankReference,
        image: photo ? { base64: photo.base64, mimeType: photo.mimeType } : null,
      });
      // What AI read from the photo is kept in the case for every later stage (src/lib/coreProblem.ts).
      onUpdateCase((prev) => applyReadProblem({
        ...prev,
        scan: {
          ...prev.scan,
          result,
          basicMode: false,
          selectedIds: result.questions.map((q) => q.id),
          marks: {},
        },
      }, 'scan', result.sourceProblem), targetCaseId);
      onToast(`선수 진단 질문 완성 (Tier ${meta.tier} · ${meta.model})`);
      if (result.sourceProblem?.figureNote) onToast(result.sourceProblem.figureNote);
    } catch (err) {
      if (err instanceof PersonalKeyRequiredClientError) {
        onPersonalKeyRequired(err.tiersAttempted, err.message);
      } else {
        setError(err instanceof Error ? err.message : 'AI 분석 중 오류가 발생했습니다.');
      }
    } finally {
      setLoading(false);
    }
  };

  const runOfflineBasic = () => {
    if (!curUnit) {
      onToast('먼저 단원을 선택해 주세요.');
      onOpenUnitPicker();
      return;
    }
    const result = buildOfflineScan(core, curUnit.id);
    onUpdateCase((prev) => ({
      ...prev,
      scan: {
        ...prev.scan,
        result,
        basicMode: true,
        selectedIds: result.questions.map((q) => q.id),
        marks: {},
      },
    }));
    onToast('교육과정 선수 계열 기반 기본 질문을 불러왔습니다.');
  };

  const loadSample = () => {
    const unit = unitMap.get(SAMPLE_CASE_DATA.unitId);
    onUpdateCase((prev) => ({
      ...prev,
      unitId: SAMPLE_CASE_DATA.unitId,
      schoolLevel: unit?.schoolLevel || 'middle',
      standardIds: unit?.standardIds || [],
      title: prev.title === '새 학습 진단 사례' ? '중1 정수와 유리수 진단 예시' : prev.title,
      scan: {
        ...prev.scan,
        problem: SAMPLE_CASE_DATA.problem,
        result: JSON.parse(JSON.stringify(SAMPLE_CASE_DATA.scan)),
        selectedIds: SAMPLE_CASE_DATA.scan.questions.map((q) => q.id),
        marks: { smp_scan_1: 's', smp_scan_2: 'x', smp_scan_3: 'o' },
        basicMode: false,
      },
    }));
    onToast('체험용 Scan 예시를 불러왔습니다 (중1 정수와 유리수).');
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
        studentResponse: q.studentResponse || '막힘',
        prereqCatalog: cat.prereqCatalog,
        depth: (q.simplerDepth || 0) + 1,
        parentQuestionId: q.id,
      });
      onUpdateCase((prev) => {
        if (!prev.scan.result) return prev;
        const idx = prev.scan.result.questions.findIndex((x) => x.id === q.id);
        if (idx < 0) return prev;
        const nextQs = [...prev.scan.result.questions];
        nextQs.splice(idx + 1, 0, question);
        return {
          ...prev,
          scan: {
            ...prev.scan,
            result: { ...prev.scan.result, questions: nextQs },
            selectedIds: [...prev.scan.selectedIds, question.id],
          },
        };
      }, targetCaseId);
      onToast(`한 단계 쉬운 질문을 추가했습니다 (Tier ${meta.tier}).`);
    } catch (err) {
      if (err instanceof PersonalKeyRequiredClientError) {
        onPersonalKeyRequired(err.tiersAttempted, err.message);
      } else {
        const fallbackText = q.ifStuck || '더 작은 자연수 예시로 먼저 뜻을 말해 볼까요?';
        const simplerQ: DiagnosticQuestion = {
          id: `q_simpler_off_${Date.now()}`,
          unitId: q.unitId,
          kind: '한 단계 쉬운 질문',
          text: fallbackText,
          purpose: '막힘 발생 시 기초 단계로 내려가 확인 (오프라인 사다리)',
          answer: '',
          supportLevel: 'unselected',
          parentQuestionId: q.id,
          simplerDepth: (q.simplerDepth || 0) + 1,
        };
        onUpdateCase((prev) => {
          if (!prev.scan.result) return prev;
          const idx = prev.scan.result.questions.findIndex((x) => x.id === q.id);
          if (idx < 0) return prev;
          const nextQs = [...prev.scan.result.questions];
          nextQs.splice(idx + 1, 0, simplerQ);
          return {
            ...prev,
            scan: {
              ...prev.scan,
              result: { ...prev.scan.result, questions: nextQs },
              selectedIds: [...prev.scan.selectedIds, simplerQ.id],
            },
          };
        }, targetCaseId);
        onToast('오프라인 기초 사다리 질문을 아래에 추가했습니다.');
      }
    } finally {
      setSimplerBusyId(null);
    }
  };

  const updateQuestion = (qid: string, patch: Partial<DiagnosticQuestion>) => {
    onUpdateCase((prev) => {
      if (!prev.scan.result) return prev;
      return {
        ...prev,
        scan: {
          ...prev.scan,
          result: {
            ...prev.scan.result,
            questions: prev.scan.result.questions.map((q) => (q.id === qid ? { ...q, ...patch } : q)),
          },
        },
      };
    });
  };

  /** Voice transcript into a question's student response, merged with the latest text (the teacher may have typed meanwhile). */
  const appendQuestionResponse = (qid: string, transcript: string) => {
    onUpdateCase((prev) => {
      if (!prev.scan.result) return prev;
      return {
        ...prev,
        scan: {
          ...prev.scan,
          result: {
            ...prev.scan.result,
            questions: prev.scan.result.questions.map((q) =>
              q.id === qid
                ? {
                    ...q,
                    studentResponse: mergeTranscriptIntoField(q.studentResponse || '', transcript, false),
                    responseUpdatedAt: new Date().toISOString(),
                  }
                : q,
            ),
          },
        },
      };
    });
  };

  const setMark = (qid: string, mark: ScanMark) => {
    onUpdateCase((prev) => {
      const cur = prev.scan.marks[qid] || '';
      const nextMark: ScanMark = cur === mark ? '' : mark;
      const stale =
        prev.feedback.result && !prev.staleStages.includes('feedback')
          ? [...prev.staleStages, 'feedback' as const]
          : prev.staleStages;
      return {
        ...prev,
        staleStages: stale,
        scan: {
          ...prev.scan,
          marks: { ...prev.scan.marks, [qid]: nextMark },
        },
      };
    });
  };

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
        <HStepsIcon stage="scan" size={48} className="stage-banner-hsteps-icon" />
        <div>
          <h2>S · 출발점 진단 (Scan)</h2>
          <p>핵심 문제를 입력하면 초·중·고 교육과정 선수 개념을 거슬러 올라가 확인 질문을 구성합니다.</p>
          <div className="row" style={{ gap: 6 }}>
            <span className="meta-tag">질문 선택과 판단은 교사가 결정</span>
            <span className="meta-tag muted">학생 반응(○·△·✕)은 E·P 단계에 연동</span>
          </div>
        </div>
      </div>

      <div className="card">
        <h3><span className="step-num">1</span>핵심 문제 입력</h3>
        <div className="field-label">문제 본문</div>
        <EditableMathField
          id="scan-problem-input"
          label="핵심 문제"
          value={scan.problem}
          onChange={(next) => onUpdateCase((prev) => withTeacherProblemText(prev, 'scan', next))}
          placeholder="예: (-2/3) ÷ (4/9) 를 계산하시오."
          rows={3}
          editLabel={scan.problem.trim() ? '수정' : '입력'}
        />
        {/* The uploaded photo first, as it is (press to see it large); under it what AI read from it. */}
        <StageProblemCard
          slot="scan"
          studentCase={studentCase}
          onUpdateCase={onUpdateCase}
          onToast={onToast}
          photo={photo}
          photoAlt="핵심 문제 사진"
          photoActions={
            <>
              <Button label="다시 자르기" variant="secondary" size="lg" icon={<Scissors size={14} />} onClick={onRecropImage} />
              <Button label="삭제" variant="destructive" size="lg" onClick={onRemoveImage} />
            </>
          }
        />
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
            label="문제 촬영"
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
        <p className="hint photo-capture-hint">글 입력, 사진 촬영·선택, 데스크톱 붙여넣기(Ctrl+V)를 지원합니다.</p>
      </div>

      <div className="row hsteps-action-row">
        <Button
          label={loading ? '선수 개념 분석 중' : '선수 질문 만들기 (AI)'}
          variant="primary"
          size="lg"
          icon={<Compass size={16} />}
          isLoading={loading}
          onClick={runScanAi}
        />
        <Button
          label="AI 없이 기본 질문 보기"
          variant="secondary"
          size="lg"
          isDisabled={loading}
          onClick={runOfflineBasic}
        />
        <Button
          label="예시 불러오기"
          variant="ghost"
          size="lg"
          isDisabled={loading}
          onClick={loadSample}
        />
      </div>

      <AiProgressBanner
        active={loading}
        feature="scan"
        title="AI가 선수 개념과 확인 질문을 분석 중입니다..."
        stageHint="핵심 문제의 풀이 단계와 연결된 선수 단원·확인 질문을 구성하고 있습니다. (보통 20~30초, 최대 약 3분)"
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
              <Button label="다시 시도" variant="primary" size="md" isDisabled={loading} onClick={runScanAi} />
              <Button label="AI 없이 기본 질문 보기" variant="secondary" size="md" isDisabled={loading} onClick={runOfflineBasic} />
            </HStack>
          </Banner>
        </div>
      )}

      {!scan.result ? (
        <div className="card">
          <EmptyState
            title="아직 생성된 선수 질문이 없습니다"
            description="단원을 고르고 핵심 문제를 입력한 뒤 선수 질문 만들기를 눌러 보세요. API 없이도 기본 질문 보기로 바로 구성할 수 있습니다."
            isCompact
            actions={<Button label="중1 예시 불러오기" variant="secondary" size="lg" onClick={loadSample} />}
          />
        </div>
      ) : (
        <>
          {scan.result.__sample && (
            <div style={{ marginBottom: 16 }}>
              <Banner
                status="info"
                title="체험용 예시 데이터"
                description="실제 AI 호출 없이 전체 진단 흐름과 영수증 발급을 테스트할 수 있습니다."
              />
            </div>
          )}

          <div className="grid-2">
            <div className="card">
              <h3><span className="step-num">2</span>이전에 배웠던 선수 개념</h3>
              <p style={{ marginTop: 0, fontWeight: 650 }}>
                <MathText text={scan.result.problemSummary} />
              </p>
              {scan.result.steps.length > 0 && (
                <ol style={{ paddingLeft: 18, margin: '8px 0 14px', fontSize: 13.5, color: 'var(--muted)' }}>
                  {scan.result.steps.map((s, i) => (
                    <li key={i} style={{ marginBottom: 4 }}>
                      <MathText text={s} />
                    </li>
                  ))}
                </ol>
              )}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {scan.result.prereq.map((p, idx) => {
                  const pu = p.unitId ? unitMap.get(p.unitId) : null;
                  return (
                    <div key={idx} className="prereq-item-card">
                      <div className="row prereq-item-head">
                        <span className="meta-tag">{pu ? pu.gradeLabel : '선수 개념'}</span>
                        <strong className="prereq-item-concept">
                          <MathText text={p.concept} />
                        </strong>
                        {p.grade && (
                          <span className="meta-tag muted">
                            {p.grade === 'direct' ? '직접 선행' : '배경 지식'}
                          </span>
                        )}
                      </div>
                      <div className="hint">
                        {pu ? `${pu.name} · ` : ''}
                        <MathText text={p.why} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="card">
              <h3>
                <span className="step-num">3</span>학생에게 건넬 질문 고르기
                <span className="hint" style={{ fontWeight: 450 }}>선택한 질문만 영수증에 포함됩니다</span>
              </h3>

              {scan.result.questions.map((q, qIdx) => {
                const checked = scan.selectedIds.includes(q.id);
                const qu = q.unitId ? unitMap.get(q.unitId) : null;
                const mk = scan.marks[q.id] || '';
                const needsSupportWarn =
                  Boolean(q.studentResponse?.trim()) && (!q.supportLevel || q.supportLevel === 'unselected');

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
                              scan: {
                                ...prev.scan,
                                selectedIds: e.target.checked
                                  ? [...new Set([...prev.scan.selectedIds, q.id])]
                                  : prev.scan.selectedIds.filter((id) => id !== q.id),
                              },
                            }))
                          }
                          aria-label={`질문 ${qIdx + 1} 영수증에 포함`}
                        />
                      </label>
                      <span className="meta-tag">{q.kind}</span>
                      {qu && <span className="meta-tag muted">{qu.shortGrade} {qu.name}</span>}
                      <div className="mark-group" role="group" aria-label={`질문 ${qIdx + 1} 학생 반응`}>
                        {(['o', 's', 'x'] as const).map((v) => (
                          <button
                            key={v}
                            type="button"
                            className={`mark-btn ${mk === v ? `on-${v}` : ''}`}
                            aria-pressed={mk === v}
                            aria-label={v === 'o' ? '이해 보임' : v === 's' ? '부분 이해 또는 망설임' : '어려움 관찰'}
                            onClick={() => setMark(q.id, v)}
                            title={v === 'o' ? '이해 보임' : v === 's' ? '부분 이해/망설임' : '어려움 관찰'}
                          >
                            {v === 'o' ? '○' : v === 's' ? '△' : '✕'}
                          </button>
                        ))}
                      </div>
                    </div>

                    <EditableMathField
                      value={q.text}
                      onChange={(next) => updateQuestion(q.id, { text: next })}
                      label={`질문 ${qIdx + 1} 내용`}
                      rows={2}
                      placeholder="학생에게 건넬 질문을 입력하세요."
                    />

                    <div className="q-guide">
                      {q.purpose && (
                        <div>
                          <strong>질문 의도:</strong> <MathText text={q.purpose} />
                        </div>
                      )}
                      {q.answer && (
                        <div>
                          <strong>예상 답:</strong> <MathText text={q.answer} />
                        </div>
                      )}
                      {q.ifStuck && (
                        <div>
                          <strong>막히면:</strong> <MathText text={q.ifStuck} />
                        </div>
                      )}
                      {q.lookFor && q.lookFor.length > 0 && (
                        <div className="hint" style={{ marginTop: 4 }}>
                          관찰 포인트:{' '}
                          {q.lookFor.map((item, li) => (
                            <span key={li}>
                              {li > 0 ? ' · ' : ''}
                              <MathText text={item} />
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="q-response-box">
                      <div className="q-response-grid">
                        <VoiceField
                          fieldLabel={`질문 ${qIdx + 1} 학생 응답`}
                          getContext={() => ({
                            question: q.text,
                            unit: curUnit ? `${curUnit.gradeLabel} ${curUnit.name}` : undefined,
                          })}
                          onTranscript={(text) => appendQuestionResponse(q.id, text)}
                        >
                          <input
                            type="text"
                            aria-label={`질문 ${qIdx + 1} 학생 응답`}
                            value={q.studentResponse || ''}
                            onChange={(e) =>
                              updateQuestion(q.id, {
                                studentResponse: e.target.value,
                                responseUpdatedAt: new Date().toISOString(),
                              })
                            }
                            placeholder="학생의 실제 말이나 짧은 답 기록 (선택)"
                          />
                        </VoiceField>
                        <select
                          value={q.supportLevel || 'unselected'}
                          onChange={(e) =>
                            updateQuestion(q.id, { supportLevel: e.target.value as SupportLevel })
                          }
                          style={{ borderColor: needsSupportWarn ? 'var(--warn)' : undefined }}
                          aria-label={`질문 ${qIdx + 1} 도움 조건`}
                        >
                          {SUPPORT_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>{opt.label}</option>
                          ))}
                        </select>
                      </div>
                      {needsSupportWarn && (
                        <Banner
                          status="warning"
                          title="도움 조건을 선택해 주세요"
                          description="학생 응답이 독립 수행인지 힌트 후 응답인지 표시해야 정확히 기록됩니다."
                        />
                      )}
                      <div className="row" style={{ justifyContent: 'flex-end' }}>
                        <Button
                          label={simplerBusyId === q.id ? '한 단계 쉬운 질문 분석 중...' : '막혔을 때 한 단계 쉬운 질문'}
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

              {scan.customQuestions.map((cq, ci) => (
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
                            scan: {
                              ...prev.scan,
                              customQuestions: prev.scan.customQuestions.filter((_, i) => i !== ci),
                            },
                          }))
                        }
                      />
                    </div>
                  </div>
                  <div style={{ fontWeight: 650 }}><MathText text={cq} /></div>
                </div>
              ))}

              <div className="row hsteps-inline-add">
                <input
                  type="text"
                  aria-label="교사 질문 직접 추가"
                  value={customText}
                  onChange={(e) => setCustomText(e.target.value)}
                  placeholder="선생님 질문 직접 추가"
                  className="hsteps-inline-add-input"
                  onKeyDown={(e) => {
                    if (isCommitEnter(e) && customText.trim()) {
                      e.preventDefault();
                      onUpdateCase((prev) => ({
                        ...prev,
                        scan: { ...prev.scan, customQuestions: [...prev.scan.customQuestions, customText.trim()] },
                      }));
                      setCustomText('');
                    }
                  }}
                />
                <Button
                  label="추가"
                  variant="secondary"
                  size="lg"
                  onClick={() => {
                    if (!customText.trim()) return;
                    onUpdateCase((prev) => ({
                      ...prev,
                      scan: { ...prev.scan, customQuestions: [...prev.scan.customQuestions, customText.trim()] },
                    }));
                    setCustomText('');
                  }}
                />
              </div>
            </div>
          </div>

          <div className="row hsteps-footer-actions">
            <Button
              label="Scan 질문 영수증 발급 (PNG · QR)"
              variant="primary"
              size="lg"
              icon={<Receipt size={16} />}
              onClick={onIssueReceipt}
            />
            <div className="row hsteps-footer-secondary">
              <Button
                label={`${safeTeachingLabel} 수업 열기`}
                variant="secondary"
                size="lg"
                icon={<ExternalLink size={16} aria-hidden="true" />}
                href={safeTeachingUrl}
                target="_blank"
                rel="noopener noreferrer"
                tooltip={`T · 수업 실행 단계 (${safeTeachingUrl}) 새 탭으로 열기`}
              />
              <Button
                label="다음 단계: 사고 드러내기 (E)"
                variant="secondary"
                size="lg"
                onClick={() => onGoStage('express')}
              />
            </div>
          </div>
        </>
      )}
    </div>
  );
}
