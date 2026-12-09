import { useState } from 'react';
import { Camera, Image as ImageIcon, Receipt, Sparkles, ArrowDownCircle } from 'lucide-react';
import type {
  CurriculumCoreData,
  DiagnosticQuestion,
  ScanMark,
  StudentCase,
  SupportLevel,
} from '../../types/domain.ts';
import { formatUnitCatalogForPrompt } from '../../lib/curriculum.ts';
import { callScanAi, callSimplerQuestionAi, PersonalKeyRequiredClientError } from '../../lib/api.ts';
import { buildOfflineScan, SAMPLE_CASE_DATA } from '../../lib/offlineHsteps.ts';
import { MathText } from '../MathText.tsx';
import type { CroppedImageResult } from '../ImageCropModal.tsx';

const SUPPORT_OPTIONS: Array<{ value: SupportLevel; label: string }> = [
  { value: 'unselected', label: '도움 조건 선택…' },
  { value: 'independent', label: '도움 없이 독립 수행' },
  { value: 'hint', label: '힌트·질문 후 수행' },
  { value: 'worked_example', label: '풀이 예시 참고 후 수행' },
  { value: 'not_attempted', label: '미시도 / 무응답' },
];

export function ScanPanel({
  core,
  studentCase,
  photo,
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
  onPickImageFile: (file: File) => void;
  onRecropImage: () => void;
  onRemoveImage: () => void;
  onUpdateCase: (updater: (prev: StudentCase) => StudentCase) => void;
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

  const unitMap = new Map(core.units.map((u) => [u.id, u]));
  const curUnit = studentCase.unitId ? unitMap.get(studentCase.unitId) : null;
  const scan = studentCase.scan;

  const runScanAi = async () => {
    if (!curUnit) {
      onToast('먼저 단원을 골라 주세요.');
      onOpenUnitPicker();
      return;
    }
    if (!scan.problem.trim() && !photo) {
      onToast('핵심 문제를 적거나 문제 사진을 넣어 주세요.');
      return;
    }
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
      onUpdateCase((prev) => ({
        ...prev,
        scan: {
          ...prev.scan,
          result,
          basicMode: false,
          selectedIds: result.questions.map((q) => q.id),
          marks: {},
        },
      }));
      onToast(`선수 진단 질문 완성 (Tier ${meta.tier} · ${meta.model})`);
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
      onToast('먼저 단원을 골라 주세요.');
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
    onToast('교육과정 선수 계열 기반 기본 질문을 불러왔어요.');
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
    onToast('체험용 Scan 예시를 불러왔어요 (중1 정수와 유리수)');
  };

  const handleSimpler = async (q: DiagnosticQuestion) => {
    if (!curUnit) return;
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
      });
      onToast(`한 단계 쉬운 질문 추가됨 (Tier ${meta.tier})`);
    } catch (err) {
      if (err instanceof PersonalKeyRequiredClientError) {
        onPersonalKeyRequired(err.tiersAttempted, err.message);
      } else {
        // Offline ladder fallback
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
        });
        onToast('오프라인 기초 사다리 질문을 아래에 추가했어요.');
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

  const setMark = (qid: string, mark: ScanMark) => {
    onUpdateCase((prev) => {
      const cur = prev.scan.marks[qid] || '';
      const nextMark: ScanMark = cur === mark ? '' : mark;
      const stale = prev.feedback.result && !prev.staleStages.includes('feedback')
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
        <div className="stage-banner-icon" style={{ background: 'var(--scan)' }}>S</div>
        <div>
          <h2>출발점 진단 · Scan</h2>
          <p>이번 수업의 핵심 문제를 넣으면 초·중·고 교육과정 선수 개념을 거슬러 올라가 확인 질문을 만듭니다.</p>
          <div className="row" style={{ gap: 6 }}>
            <span className="pill">H · 핵심 문제와 질문 선택은 선생님이</span>
            <span className="pill muted">학생 반응 ○△✕는 E·P 단계에 자동 연동</span>
          </div>
        </div>
      </div>

      <div className="card">
        <h3><span className="step-num">1</span>핵심 문제 입력</h3>
        <textarea
          value={scan.problem}
          onChange={(e) =>
            onUpdateCase((prev) => ({ ...prev, scan: { ...prev.scan, problem: e.target.value } }))
          }
          placeholder="예: (-2/3) ÷ (4/9) 를 계산하시오. (수식은 $...$ LaTeX 입력 지원 · 캡처 후 Ctrl+V 붙여넣기 가능)"
          rows={3}
        />
        {scan.problem.includes('$') && (
          <div className="q-guide" style={{ marginTop: 8 }}>
            <span className="hint" style={{ display: 'block', marginBottom: 4 }}>수식 미리보기</span>
            <MathText text={scan.problem} />
          </div>
        )}
        {photo && (
          <div className="photo-thumb">
            <img src={photo.url} alt="첨부한 핵심 문제" />
            <div className="photo-thumb-acts">
              <button type="button" className="sm" onClick={onRecropImage}>✂ 다시 자르기</button>
              <button type="button" className="sm danger-btn" onClick={onRemoveImage}>삭제</button>
            </div>
          </div>
        )}
        <div className="row" style={{ marginTop: 12 }}>
          <label className="sm" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 12px', border: '1px solid var(--line)', borderRadius: 10, cursor: 'pointer', fontWeight: 650, fontSize: 13 }}>
            <Camera size={15} /> 문제 촬영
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
          <span className="hint">글 입력, 사진 촬영/선택, 캡처 후 Ctrl+V 모두 지원해요.</span>
        </div>
      </div>

      <div className="row" style={{ marginBottom: 16 }}>
        <button type="button" className="primary" onClick={runScanAi} disabled={loading}>
          <Sparkles size={16} />
          {loading ? '선수 개념 거슬러 올라가는 중…' : '선수 질문 만들기 (AI)'}
        </button>
        <button type="button" onClick={runOfflineBasic} disabled={loading}>
          AI 없이 기본 질문 보기
        </button>
        <button type="button" className="ghost" onClick={loadSample} disabled={loading}>
          예시 불러오기
        </button>
      </div>

      {error && <div className="notice danger">{error}</div>}

      {!scan.result ? (
        <div className="card" style={{ textAlign: 'center', padding: 34 }}>
          <p className="hint" style={{ margin: 0 }}>
            단원을 고르고 핵심 문제를 넣은 뒤 <strong>선수 질문 만들기</strong>를 눌러 주세요.<br />
            API 크레딧이 없어도 <strong>AI 없이 기본 질문 보기</strong>로 초·중·고 선수 계열 질문을 바로 만들 수 있어요.
          </p>
        </div>
      ) : (
        <>
          {scan.result.__sample && (
            <div className="notice">체험용 예시 데이터입니다. 실제 AI 호출 없이 전체 흐름을 테스트할 수 있어요.</div>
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
                    <div
                      key={idx}
                      style={{
                        padding: '12px 14px',
                        borderRadius: 14,
                        background: '#f6f9ff',
                        border: '1px solid #dce7fa',
                      }}
                    >
                      <div className="row" style={{ gap: 6, marginBottom: 4 }}>
                        <span className="pill">{pu ? pu.gradeLabel : '선수 개념'}</span>
                        <strong style={{ fontSize: 14.5 }}>{p.concept}</strong>
                        {p.grade && (
                          <span className="pill muted" style={{ fontSize: 11 }}>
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
                <span className="hint" style={{ fontWeight: 400 }}>체크한 질문만 영수증에 들어가요</span>
              </h3>
              {scan.result.questions.map((q) => {
                const checked = scan.selectedIds.includes(q.id);
                const qu = q.unitId ? unitMap.get(q.unitId) : null;
                const mk = scan.marks[q.id] || '';
                const needsSupportWarn =
                  Boolean(q.studentResponse?.trim()) && (!q.supportLevel || q.supportLevel === 'unselected');

                return (
                  <div key={q.id} className={`q-card ${checked ? '' : 'off'} ${q.simplerDepth ? 'simpler' : ''}`}>
                    <div className="q-head">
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
                        aria-label="영수증에 질문 포함"
                        style={{ width: 18, height: 18, accentColor: 'var(--workspace-blue)' }}
                      />
                      <span className="pill">{q.kind}</span>
                      {qu && <span className="pill muted">{qu.shortGrade} {qu.name}</span>}
                      <div className="mark-group" style={{ marginLeft: 'auto' }}>
                        <span className="hint" style={{ fontSize: 11.5 }}>반응</span>
                        {(['o', 's', 'x'] as const).map((v) => (
                          <button
                            key={v}
                            type="button"
                            className={`mark-btn ${mk === v ? `on-${v}` : ''}`}
                            onClick={() => setMark(q.id, v)}
                            title={v === 'o' ? '이해 보임' : v === 's' ? '부분 이해/망설임' : '어려움 관찰'}
                          >
                            {v === 'o' ? '○' : v === 's' ? '△' : '✕'}
                          </button>
                        ))}
                      </div>
                    </div>

                    <textarea
                      value={q.text}
                      onChange={(e) => updateQuestion(q.id, { text: e.target.value })}
                      rows={2}
                      style={{ minHeight: 62 }}
                    />
                    {q.text.includes('$') && (
                      <div style={{ marginTop: 6, fontSize: 14.5 }}>
                        <MathText text={q.text} />
                      </div>
                    )}

                    <div className="q-guide">
                      {q.purpose && <div><strong>질문 의도:</strong> {q.purpose}</div>}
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
                          관찰 포인트: {q.lookFor.join(' · ')}
                        </div>
                      )}
                    </div>

                    <div className="q-response-box">
                      <div className="row" style={{ gap: 8 }}>
                        <input
                          type="text"
                          value={q.studentResponse || ''}
                          onChange={(e) =>
                            updateQuestion(q.id, {
                              studentResponse: e.target.value,
                              responseUpdatedAt: new Date().toISOString(),
                            })
                          }
                          placeholder="학생의 실제 말이나 짧은 답을 기록해 두세요 (선택)"
                          style={{ flex: 1, minHeight: 38 }}
                        />
                        <select
                          value={q.supportLevel || 'unselected'}
                          onChange={(e) =>
                            updateQuestion(q.id, { supportLevel: e.target.value as SupportLevel })
                          }
                          style={{
                            width: 195,
                            minHeight: 38,
                            borderColor: needsSupportWarn ? 'var(--warn)' : undefined,
                          }}
                          aria-label="도움 조건 선택"
                        >
                          {SUPPORT_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>{opt.label}</option>
                          ))}
                        </select>
                      </div>
                      {needsSupportWarn && (
                        <span style={{ fontSize: 12, color: 'var(--warn)', fontWeight: 650 }}>
                          ⚠ 학생 응답을 입력했습니다. 독립 수행인지 힌트 후 응답인지 도움 조건을 선택해 주세요.
                        </span>
                      )}
                      <div className="row" style={{ justifyContent: 'flex-end' }}>
                        <button
                          type="button"
                          className="sm ghost"
                          disabled={simplerBusyId === q.id || (q.simplerDepth || 0) >= 2}
                          onClick={() => handleSimpler(q)}
                        >
                          <ArrowDownCircle size={14} />
                          {simplerBusyId === q.id ? '쉬운 질문 생성 중…' : '막혔어요 · 한 단계 쉬운 질문'}
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}

              {scan.customQuestions.map((cq, ci) => (
                <div key={ci} className="q-card">
                  <div className="q-head">
                    <span className="pill muted">교사 질문</span>
                    <button
                      type="button"
                      className="sm ghost"
                      style={{ marginLeft: 'auto' }}
                      onClick={() =>
                        onUpdateCase((prev) => ({
                          ...prev,
                          scan: {
                            ...prev.scan,
                            customQuestions: prev.scan.customQuestions.filter((_, i) => i !== ci),
                          },
                        }))
                      }
                    >
                      삭제
                    </button>
                  </div>
                  <div style={{ fontWeight: 650 }}><MathText text={cq} /></div>
                </div>
              ))}

              <div className="row" style={{ marginTop: 10 }}>
                <input
                  type="text"
                  value={customText}
                  onChange={(e) => setCustomText(e.target.value)}
                  placeholder="선생님 질문 직접 추가"
                  style={{ flex: 1 }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && customText.trim()) {
                      onUpdateCase((prev) => ({
                        ...prev,
                        scan: { ...prev.scan, customQuestions: [...prev.scan.customQuestions, customText.trim()] },
                      }));
                      setCustomText('');
                    }
                  }}
                />
                <button
                  type="button"
                  onClick={() => {
                    if (!customText.trim()) return;
                    onUpdateCase((prev) => ({
                      ...prev,
                      scan: { ...prev.scan, customQuestions: [...prev.scan.customQuestions, customText.trim()] },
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
            <button type="button" className="primary" onClick={onIssueReceipt}>
              <Receipt size={16} /> Scan 질문 영수증 발급 (PNG · QR 링크)
            </button>
            <button type="button" onClick={() => onGoStage('express')}>
              다음 단계: E 사고 드러내기 →
            </button>
          </div>
        </>
      )}
    </div>
  );
}
