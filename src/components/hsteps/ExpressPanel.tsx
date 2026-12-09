import { useState } from 'react';
import { ArrowDownCircle, Camera, CheckCircle2, Image as ImageIcon, Receipt, RotateCw, Sparkles, XCircle } from 'lucide-react';
import type {
  CurriculumCoreData,
  DiagnosticQuestion,
  StudentCase,
  SupportLevel,
} from '../../types/domain.ts';
import { formatUnitCatalogForPrompt, getPrereqLevels } from '../../lib/curriculum.ts';
import { callExpressAi, callSimplerQuestionAi, PersonalKeyRequiredClientError } from '../../lib/api.ts';
import { buildOfflineExpress, ERROR_TYPES, RESULT_STYLES, SAMPLE_CASE_DATA } from '../../lib/offlineHsteps.ts';
import { MathText } from '../MathText.tsx';
import type { CroppedImageResult } from '../ImageCropModal.tsx';

export function ExpressPanel({
  core,
  studentCase,
  photo,
  photoExpiresAt,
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
  onPickImageFile: (file: File) => void;
  onRecropImage: () => void;
  onRemoveImage: () => void;
  onUpdateCase: (updater: (prev: StudentCase) => StudentCase) => void;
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

  const unitMap = new Map(core.units.map((u) => [u.id, u]));
  const curUnit = studentCase.unitId ? unitMap.get(studentCase.unitId) : null;
  const ex = studentCase.express;

  const summarizeScanSignals = () => {
    if (!studentCase.scan.result) return '';
    return studentCase.scan.result.questions
      .map((q) => {
        const mk = studentCase.scan.marks[q.id];
        if (!mk && !q.studentResponse) return '';
        const sym = mk === 'o' ? '○' : mk === 's' ? '△' : mk === 'x' ? '✕' : '-';
        return `[${sym}] ${q.text}${q.studentResponse ? ` -> 학생답: "${q.studentResponse}" (${q.supportLevel || '미선택'})` : ''}`;
      })
      .filter(Boolean)
      .join(' / ');
  };

  const runExpressAi = async (fromFixedText: boolean) => {
    if (!curUnit) {
      onToast('먼저 단원을 골라 주세요.');
      onOpenUnitPicker();
      return;
    }
    const fixed = fromFixedText ? (ex.result?.transcript || '').trim() : '';
    if (fromFixedText && !fixed) {
      onToast('손글씨 전사 칸이 비어 있어요.');
      return;
    }
    if (!fromFixedText && !photo && !ex.memo.trim()) {
      onToast('학생 풀이 사진이나 면담 메모를 먼저 넣어 주세요.');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const cat = formatUnitCatalogForPrompt(core, curUnit.id);
      const { result, meta } = await callExpressAi({
        unitLabel: `${curUnit.gradeLabel} ${curUnit.name}`,
        unitId: curUnit.id,
        standardsText: cat.standardsText,
        problem: ex.problem.trim() || studentCase.scan.problem.trim(),
        memo: ex.memo.trim(),
        fixedTranscript: fixed || undefined,
        scanSummary: summarizeScanSignals() || undefined,
        prereqCatalog: cat.prereqCatalog,
        image: !fromFixedText && photo ? { base64: photo.base64, mimeType: photo.mimeType } : null,
      });
      onUpdateCase((prev) => ({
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
      }));
      onToast(`풀이 진단 완료 (Tier ${meta.tier} · ${meta.model})`);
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
      onToast('먼저 단원을 골라 주세요.');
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
    onToast('직접 선택 모드를 열었어요.');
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
    onToast('체험용 Express 풀이 진단 예시를 불러왔어요.');
  };

  const handleSimpler = async (q: DiagnosticQuestion) => {
    if (!curUnit) return;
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
      });
      onToast(`한 단계 쉬운 질문 추가됨 (Tier ${meta.tier})`);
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
        });
        onToast('오프라인 기초 사다리 질문을 추가했어요.');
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
        <div className="stage-banner-icon" style={{ background: 'var(--express)' }}>E</div>
        <div>
          <h2>사고 드러내기 · Express</h2>
          <p>학생 풀이를 올리면 <strong>원응답 인용 근거</strong>와 함께 <strong>❶ 왜 틀렸지 · ❷ 전에 무엇을 배웠지 · ❸ 무엇을 보완할까</strong>를 진단합니다.</p>
          <div className="row" style={{ gap: 6 }}>
            <span className="pill">H · 전사 확인과 오류 판단 승인은 선생님이</span>
            <span className="pill muted">풀이 사진은 설정 기간(7~30일) 후 자동 삭제</span>
          </div>
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <h3><span className="step-num">1</span>문제 <span className="hint">(선택)</span></h3>
          <textarea
            value={ex.problem}
            onChange={(e) =>
              onUpdateCase((prev) => ({ ...prev, express: { ...prev.express, problem: e.target.value } }))
            }
            placeholder="학생이 푼 문제를 적거나 Scan에서 가져오세요."
            rows={3}
          />
          <div className="row" style={{ marginTop: 10 }}>
            <button
              type="button"
              className="sm"
              onClick={() => {
                if (!studentCase.scan.problem.trim()) {
                  onToast('Scan 단계에 적힌 핵심 문제가 없어요.');
                  return;
                }
                onUpdateCase((prev) => ({
                  ...prev,
                  express: { ...prev.express, problem: prev.scan.problem },
                }));
                onToast('Scan의 핵심 문제를 가져왔어요.');
              }}
            >
              ↓ Scan 핵심 문제 가져오기
            </button>
          </div>
        </div>

        <div className="card">
          <h3><span className="step-num">2</span>학생 풀이 사진</h3>
          <div
            className={`paste-zone ${drag ? 'drag' : ''}`}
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
            여기를 클릭하고 Ctrl+V (⌘V)로 캡처 풀이 붙여넣기<br />
            <span className="hint">또는 사진 파일을 끌어다 놓으세요</span>
          </div>

          {photo && (
            <div className="photo-thumb">
              <img src={photo.url} alt="첨부한 학생 풀이" />
              <div className="photo-thumb-acts">
                <button type="button" className="sm" onClick={onRecropImage}>✂ 다시 자르기</button>
                <button type="button" className="sm danger-btn" onClick={onRemoveImage}>즉시 삭제</button>
              </div>
            </div>
          )}

          <div className="row" style={{ marginTop: 10 }}>
            <label className="sm" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 12px', border: '1px solid var(--express)', background: 'var(--express-soft)', color: 'var(--express)', borderRadius: 10, cursor: 'pointer', fontWeight: 700, fontSize: 13 }}>
              <Camera size={15} /> 풀이 촬영
              <input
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
            </label>
            <label className="sm" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 12px', border: '1px solid var(--line)', borderRadius: 10, cursor: 'pointer', fontWeight: 650, fontSize: 13 }}>
              <ImageIcon size={15} /> 사진 선택
              <input
                type="file"
                accept="image/*"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) onPickImageFile(f);
                  e.target.value = '';
                }}
              />
            </label>
          </div>
          <p className="hint" style={{ margin: '8px 0 0' }}>
            학생 실명이 보이지 않게 촬영해 주세요.
            {photoExpiresAt ? ` (단기 보관 만료 예정: ${new Date(photoExpiresAt).toLocaleDateString('ko-KR')})` : ''}
          </p>
        </div>
      </div>

      <div className="card">
        <h3><span className="step-num">3</span>면담·관찰 메모 <span className="hint">(선택)</span></h3>
        <textarea
          value={ex.memo}
          onChange={(e) =>
            onUpdateCase((prev) => ({ ...prev, express: { ...prev.express, memo: e.target.value } }))
          }
          placeholder="예: 역수를 어디에 취하는지 물었더니 '앞에 있는 걸 뒤집는다'고 말함"
          rows={2}
        />
      </div>

      <div className="row" style={{ marginBottom: 16 }}>
        <button type="button" className="btn-express" onClick={() => runExpressAi(false)} disabled={loading}>
          <Sparkles size={16} />
          {loading ? '손글씨 읽고 근거 찾는 중…' : '풀이 분석하기 (AI)'}
        </button>
        <button type="button" onClick={runManual} disabled={loading}>
          AI 없이 직접 고르기
        </button>
        <button type="button" className="ghost" onClick={loadSample} disabled={loading}>
          예시 불러오기
        </button>
      </div>

      {error && <div className="notice danger">{error}</div>}

      {!ex.result ? (
        <div className="card" style={{ textAlign: 'center', padding: 34 }}>
          <p className="hint" style={{ margin: 0 }}>
            학생 풀이 사진이나 면담 메모를 넣고 <strong>풀이 분석하기</strong>를 눌러 주세요.
          </p>
        </div>
      ) : (
        <>
          <div className="grid-2">
            {/* 왼쪽: 전사 확인 + 배움잇다 근거 인용 + H-STEPS 3대 질문 */}
            <div className="card">
              <h3><span className="step-num">4</span>{ex.manualMode ? '선생님 진단' : '전사 원문과 근거 진단'}</h3>
              {!ex.manualMode && (
                <div style={{ marginBottom: 14 }}>
                  <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
                    <label style={{ fontSize: 13, fontWeight: 700 }}>손글씨 인식 원문</label>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 650, color: ex.result.transcriptConfirmed ? 'var(--ok)' : 'var(--warn)', cursor: 'pointer' }}>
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
                      실제 학생 풀이와 대조 확인함
                    </label>
                  </div>
                  <textarea
                    value={ex.result.transcript}
                    onChange={(e) =>
                      onUpdateCase((prev) => ({
                        ...prev,
                        express: {
                          ...prev.express,
                          result: prev.express.result
                            ? { ...prev.express.result, transcript: e.target.value, transcriptConfirmed: false }
                            : null,
                        },
                      }))
                    }
                    rows={4}
                    style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 13.5 }}
                  />
                  <button
                    type="button"
                    className="sm"
                    style={{ marginTop: 8 }}
                    onClick={() => runExpressAi(true)}
                    disabled={loading}
                  >
                    <RotateCw size={13} /> 고친 원문으로 다시 진단
                  </button>
                </div>
              )}

              {/* 배움잇다: 이해 근거 & 오류 관찰 제안 (교사 승인/기각) */}
              {ex.result.understandingEvidence.length > 0 && (
                <div style={{ marginBottom: 14 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 800, color: '#265c9c', marginBottom: 6 }}>
                    관찰된 이해의 근거 (배움잇다)
                  </div>
                  {ex.result.understandingEvidence.map((ev, i) => (
                    <div key={i} className="evidence-quote">
                      <span className="pill ok" style={{ fontSize: 11 }}>{ev.segmentId} · 이해 근거</span>
                      <blockquote>{ev.quote}</blockquote>
                      <div>{ev.interpretation}</div>
                    </div>
                  ))}
                </div>
              )}

              {ex.result.errorObservations.length > 0 && (
                <div style={{ marginBottom: 14 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 800, color: 'var(--danger)', marginBottom: 6 }}>
                    AI 오류 관찰 제안 (교사 확인 필요)
                  </div>
                  {ex.result.errorObservations.map((obs, i) => (
                    <div key={i} className="evidence-quote err">
                      <div className="row" style={{ justifyContent: 'space-between' }}>
                        <span className="pill danger" style={{ fontSize: 11 }}>{obs.segmentId} · {obs.label}</span>
                        <div className="row" style={{ gap: 4 }}>
                          <button
                            type="button"
                            className={`sm ${obs.teacherDecision === 'accepted' ? 'btn-express' : ''}`}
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
                            <CheckCircle2 size={13} /> 채택
                          </button>
                          <button
                            type="button"
                            className={`sm ${obs.teacherDecision === 'rejected' ? 'danger-btn' : ''}`}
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
                            <XCircle size={13} /> 보류·기각
                          </button>
                        </div>
                      </div>
                      <blockquote>{obs.quote}</blockquote>
                      <div>{obs.reason}</div>
                    </div>
                  ))}
                </div>
              )}

              {/* H-STEPS 결과 · 답 비교 · 3대 핵심 질문 */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div>
                  <div className="hint" style={{ fontWeight: 700, marginBottom: 4 }}>풀이 결과</div>
                  <div className="row" style={{ gap: 6 }}>
                    {(['정답', '부분 정답', '오답'] as const).map((k) => (
                      <button
                        key={k}
                        type="button"
                        className="sm"
                        style={
                          ex.result?.result === k
                            ? {
                                background: RESULT_STYLES[k].bg,
                                borderColor: RESULT_STYLES[k].color,
                                color: RESULT_STYLES[k].color,
                                fontWeight: 800,
                              }
                            : undefined
                        }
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
                    ))}
                  </div>
                </div>

                <div className="grid-2" style={{ gap: 10 }}>
                  <div>
                    <label style={{ fontSize: 12, fontWeight: 700, color: ex.result.result === '정답' ? 'var(--ok)' : 'var(--danger)' }}>
                      학생 답
                    </label>
                    <input
                      type="text"
                      value={ex.result.studentAnswer}
                      onChange={(e) =>
                        onUpdateCase((prev) => ({
                          ...prev,
                          express: {
                            ...prev.express,
                            result: prev.express.result ? { ...prev.express.result, studentAnswer: e.target.value } : null,
                          },
                        }))
                      }
                    />
                  </div>
                  <div>
                    <label style={{ fontSize: 12, fontWeight: 700, color: 'var(--ok)' }}>정답 (교사 검산 필수)</label>
                    <input
                      type="text"
                      value={ex.result.correctAnswer}
                      onChange={(e) =>
                        onUpdateCase((prev) => ({
                          ...prev,
                          express: {
                            ...prev.express,
                            result: prev.express.result ? { ...prev.express.result, correctAnswer: e.target.value } : null,
                          },
                        }))
                      }
                    />
                  </div>
                </div>

                <div>
                  <div className="hint" style={{ fontWeight: 700, marginBottom: 4 }}>오류 유형</div>
                  <div className="row" style={{ gap: 6 }}>
                    {Object.keys(ERROR_TYPES).map((et) => (
                      <button
                        key={et}
                        type="button"
                        className={ex.result?.errorType === et ? 'sm primary' : 'sm'}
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
                  <label style={{ fontSize: 13, fontWeight: 800, color: 'var(--ink)' }}>❶ 왜 틀렸지? (관찰 가설)</label>
                  <textarea
                    rows={2}
                    value={ex.result.diagnosis}
                    onChange={(e) =>
                      onUpdateCase((prev) => ({
                        ...prev,
                        express: {
                          ...prev.express,
                          result: prev.express.result ? { ...prev.express.result, diagnosis: e.target.value } : null,
                        },
                      }))
                    }
                  />
                </div>

                <div>
                  <label style={{ fontSize: 13, fontWeight: 800, color: 'var(--ink)' }}>❷ 전에 무엇을 배웠지? (뿌리 단원)</label>
                  <select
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
                  {ex.result.rootConcept && <div className="hint" style={{ marginTop: 4 }}>{ex.result.rootConcept}</div>}
                </div>

                <div>
                  <label style={{ fontSize: 13, fontWeight: 800, color: 'var(--ink)' }}>❸ 무엇을 보완할까?</label>
                  <input
                    type="text"
                    value={ex.result.remedy}
                    onChange={(e) =>
                      onUpdateCase((prev) => ({
                        ...prev,
                        express: {
                          ...prev.express,
                          result: prev.express.result ? { ...prev.express.result, remedy: e.target.value } : null,
                        },
                      }))
                    }
                  />
                </div>
              </div>
            </div>

            {/* 오른쪽: 학생에게 던질 질문 + 한 단계 쉬운 질문 + 영수증 한마디 */}
            <div className="card">
              <h3><span className="step-num">5</span>학생에게 던질 질문</h3>
              <label style={{ fontSize: 12.5, fontWeight: 700, display: 'block', marginBottom: 4 }}>
                영수증 한마디 <span className="hint">(학생이 봐요 · 정답 미노출)</span>
              </label>
              <textarea
                rows={2}
                value={ex.result.analysis}
                onChange={(e) =>
                  onUpdateCase((prev) => ({
                    ...prev,
                    express: {
                      ...prev.express,
                      result: prev.express.result ? { ...prev.express.result, analysis: e.target.value } : null,
                    },
                  }))
                }
                style={{ marginBottom: 14 }}
              />

              {ex.result.questions.map((q) => {
                const checked = ex.selectedIds.includes(q.id);
                const qu = q.unitId ? unitMap.get(q.unitId) : null;
                return (
                  <div key={q.id} className={`q-card ${checked ? '' : 'off'} ${q.simplerDepth ? 'simpler' : ''}`}>
                    <div className="q-head">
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
                        style={{ width: 18, height: 18, accentColor: 'var(--express)' }}
                      />
                      <span className="pill">{q.kind}</span>
                      {qu && <span className="pill muted">{qu.shortGrade} {qu.name}</span>}
                    </div>
                    <textarea
                      rows={2}
                      value={q.text}
                      onChange={(e) =>
                        onUpdateCase((prev) => ({
                          ...prev,
                          express: {
                            ...prev.express,
                            result: prev.express.result
                              ? {
                                  ...prev.express.result,
                                  questions: prev.express.result.questions.map((x) =>
                                    x.id === q.id ? { ...x, text: e.target.value } : x,
                                  ),
                                }
                              : null,
                          },
                        }))
                      }
                      style={{ minHeight: 62 }}
                    />
                    {q.text.includes('$') && (
                      <div style={{ marginTop: 6, fontSize: 14.5 }}>
                        <MathText text={q.text} />
                      </div>
                    )}
                    <div className="q-guide">
                      {q.purpose && <div><strong>의도:</strong> {q.purpose}</div>}
                      {q.answer && (
                        <div>
                          <strong>예상 답:</strong> <MathText text={q.answer} />
                        </div>
                      )}
                    </div>
                    <div className="q-response-box">
                      <div className="row" style={{ gap: 8 }}>
                        <input
                          type="text"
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
                          style={{ flex: 1, minHeight: 36 }}
                        />
                        <select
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
                          style={{ width: 175, minHeight: 36 }}
                        >
                          <option value="unselected">도움 조건 선택…</option>
                          <option value="independent">도움 없이 응답</option>
                          <option value="hint">힌트 후 응답</option>
                          <option value="worked_example">예시 참고 후 응답</option>
                          <option value="not_attempted">미시도</option>
                        </select>
                      </div>
                      <div className="row" style={{ justifyContent: 'flex-end' }}>
                        <button
                          type="button"
                          className="sm ghost"
                          disabled={simplerBusyId === q.id || (q.simplerDepth || 0) >= 2}
                          onClick={() => handleSimpler(q)}
                        >
                          <ArrowDownCircle size={14} />
                          {simplerBusyId === q.id ? '생성 중…' : '막혔어요 · 한 단계 쉬운 질문'}
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}

              {ex.result.basicItem?.text && (
                <div className={`q-card ${ex.includeBasicItem ? '' : 'off'}`}>
                  <div className="q-head">
                    <input
                      type="checkbox"
                      checked={ex.includeBasicItem}
                      onChange={(e) =>
                        onUpdateCase((prev) => ({
                          ...prev,
                          express: { ...prev.express, includeBasicItem: e.target.checked },
                        }))
                      }
                      style={{ width: 18, height: 18 }}
                    />
                    <span className="pill ok">기초학력 확인 문항</span>
                  </div>
                  <div style={{ fontWeight: 650 }}><MathText text={ex.result.basicItem.text} /></div>
                  <div className="hint" style={{ marginTop: 4 }}>
                    답: <MathText text={ex.result.basicItem.answer} />
                  </div>
                </div>
              )}

              <div className="row" style={{ marginTop: 10 }}>
                <input
                  type="text"
                  value={customText}
                  onChange={(e) => setCustomText(e.target.value)}
                  placeholder="풀이를 보고 선생님 질문 추가"
                  style={{ flex: 1 }}
                />
                <button
                  type="button"
                  onClick={() => {
                    if (!customText.trim()) return;
                    onUpdateCase((prev) => ({
                      ...prev,
                      express: { ...prev.express, customQuestions: [...prev.express.customQuestions, customText.trim()] },
                    }));
                    setCustomText('');
                  }}
                >
                  추가
                </button>
              </div>
            </div>
          </div>

          <div className="row" style={{ justifyContent: 'space-between', marginTop: 6 }}>
            <button type="button" className="btn-express" onClick={onIssueReceipt}>
              <Receipt size={16} /> Express 질문 영수증 발급 (PNG · QR 링크)
            </button>
            <button type="button" onClick={() => onGoStage('feedback')}>
              다음 단계: P 맞춤 피드백 →
            </button>
          </div>
        </>
      )}
    </div>
  );
}
