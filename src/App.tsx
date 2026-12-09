import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ClipboardList,
  Compass,
  FolderClock,
  Home,
  KeyRound,
  Settings,
} from 'lucide-react';
import type {
  AiProviderStatus,
  CurriculumCoreData,
  CurriculumUnit,
  HStepsStage,
  ReceiptSnapshot,
  ReconstructedItem,
  StudentCase,
} from './types/domain.ts';
import { loadCurriculumCore } from './lib/curriculum.ts';
import {
  clearLocalStudentCache,
  deleteCaseRecord,
  deleteShortTermPhoto,
  fetchAiStatus,
  loadCases,
  nextReceiptSerial,
  saveCaseRecord,
  uploadShortTermPhoto,
} from './lib/api.ts';
import { computeReviewReasons } from './lib/reviewQueue.ts';
import { createBlankCase, haeyo, RESULT_STYLES, SAMPLE_CASE_DATA } from './lib/offlineHsteps.ts';
import { assertStudentSafeSnapshot } from './lib/figure/variantFigureGuard.ts';
import { getSupabase } from './lib/supabase.ts';
import { HomeView } from './components/HomeView.tsx';
import { WorkspaceFlow } from './components/hsteps/WorkspaceFlow.tsx';
import { CasesView } from './components/CasesView.tsx';
import { LineageMap } from './components/LineageMap.tsx';
import { SettingsView } from './components/SettingsView.tsx';
import { CurriculumModal } from './components/CurriculumModal.tsx';
import { ImageCropModal, readFileAsDataUrl, type CroppedImageResult } from './components/ImageCropModal.tsx';
import { ReceiptModal } from './components/ReceiptModal.tsx';
import { PublicReceiptPage } from './components/PublicReceiptPage.tsx';

type NavTab = 'home' | 'workspace' | 'cases' | 'curriculum' | 'settings';

const DEFAULT_AI_STATUS: AiProviderStatus = {
  mode: 'local-offline',
  tier1Claude: { configured: false, available: false, model: 'claude-sonnet-4-6' },
  tier2Vertex: {
    configured: false,
    available: false,
    model: 'gemini-4-neon',
    thinkingLevel: 'XHIGH',
    fallbackModel: 'gemini-4-hydrogen',
  },
  tier3PersonalKey: { anthropicSaved: false, anthropicMask: null, geminiSaved: false, geminiMask: null },
  teacherDailyUsed: 0,
  teacherDailyLimit: 40,
  activeTier: 0,
  photoRetentionDays: 14,
};

function formatNow(): string {
  const d = new Date();
  return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function App() {
  // Public student receipt route `/r/:token` (strict 32-hex)
  const publicToken = useMemo(() => {
    const m = /^\/r\/([a-f0-9]{32})$/i.exec(window.location.pathname);
    return m ? m[1] : null;
  }, []);

  if (publicToken) {
    return <PublicReceiptPage token={publicToken} />;
  }

  return <TeacherWorkspaceApp />;
}

function TeacherWorkspaceApp() {
  const [nav, setNav] = useState<NavTab>('home');
  const [core, setCore] = useState<CurriculumCoreData | null>(null);
  const [cases, setCases] = useState<StudentCase[]>([]);
  const [activeCase, setActiveCase] = useState<StudentCase>(() => createBlankCase());
  const [aiStatus, setAiStatus] = useState<AiProviderStatus>(DEFAULT_AI_STATUS);
  const [userEmail, setUserEmail] = useState<string | null>(null);
  const [photoRetentionDays, setPhotoRetentionDays] = useState(14);

  // Photos (in-memory cropped preview + optional Supabase short-term photo ID)
  const [scanPhoto, setScanPhoto] = useState<CroppedImageResult | null>(null);
  const [expressPhoto, setExpressPhoto] = useState<CroppedImageResult | null>(null);
  const [expressPhotoExpiresAt, setExpressPhotoExpiresAt] = useState<string | null>(null);
  const [cropState, setCropState] = useState<{ slot: 'scan' | 'express'; src: string } | null>(null);

  // Modals & UI feedback
  const [unitModalOpen, setUnitModalOpen] = useState(false);
  const [receiptSnapshot, setReceiptSnapshot] = useState<ReceiptSnapshot | null>(null);
  const [personalKeyPrompt, setPersonalKeyPrompt] = useState<{ msg: string; tiers: string[] } | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
  }, []);

  useEffect(() => {
    if (!toastMsg) return;
    const t = setTimeout(() => setToastMsg(null), 2800);
    return () => clearTimeout(t);
  }, [toastMsg]);

  const refreshStatus = useCallback(async () => {
    const st = await fetchAiStatus();
    setAiStatus(st);
    setPhotoRetentionDays(st.photoRetentionDays || 14);
  }, []);

  useEffect(() => {
    loadCurriculumCore()
      .then((data) => setCore(data))
      .catch(() => showToast('교육과정 데이터를 불러오지 못했습니다.'));
    loadCases().then((list) => setCases(list));
    refreshStatus();

    const sb = getSupabase();
    if (sb) {
      sb.auth.getSession().then(({ data }) => {
        setUserEmail(data.session?.user?.email || null);
      });
      const { data: sub } = sb.auth.onAuthStateChange((event, session) => {
        if (event === 'SIGNED_OUT') {
          clearLocalStudentCache();
          setCases([]);
          setActiveCase(createBlankCase());
          setScanPhoto(null);
          setExpressPhoto(null);
          setExpressPhotoExpiresAt(null);
        }
        setUserEmail(session?.user?.email || null);
        loadCases().then((list) => setCases(list));
        refreshStatus();
      });
      return () => sub.subscription.unsubscribe();
    }
  }, [refreshStatus, showToast]);

  const persistCase = useCallback((next: StudentCase) => {
    saveCaseRecord(next)
      .then((saved) => {
        setCases((prev) => {
          const idx = prev.findIndex((x) => x.id === saved.id);
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = saved;
            return copy;
          }
          return [saved, ...prev];
        });
      })
      .catch((err) => {
        showToast(err instanceof Error ? err.message : '사례 저장 중 오류가 발생했습니다.');
      });
  }, [showToast]);

  const updateActiveCase = useCallback(
    (updater: (prev: StudentCase) => StudentCase) => {
      setActiveCase((prev) => {
        const next = updater(prev);
        persistCase(next);
        return next;
      });
    },
    [persistCase],
  );

  const updateCaseById = useCallback(
    (id: string, updater: (prev: StudentCase) => StudentCase) => {
      setCases((prev) =>
        prev.map((c) => {
          if (c.id !== id) return c;
          const next = updater(c);
          saveCaseRecord(next);
          if (activeCase.id === id) setActiveCase(next);
          return next;
        }),
      );
    },
    [activeCase.id],
  );

  const reviewQueueCount = useMemo(
    () => cases.filter((c) => computeReviewReasons(c).length > 0).length,
    [cases],
  );

  const handleSelectUnit = (u: CurriculumUnit) => {
    updateActiveCase((prev) => ({
      ...prev,
      unitId: u.id,
      schoolLevel: u.schoolLevel,
      standardIds: u.standardIds,
      title: prev.title === '새 학습 진단 사례' ? `${u.gradeLabel} ${u.name}` : prev.title,
    }));
    showToast(`${u.gradeLabel} ${u.name} 단원을 골랐어요.`);
  };

  const handlePickPhoto = async (slot: 'scan' | 'express', file: File) => {
    try {
      const src = await readFileAsDataUrl(file);
      setCropState({ slot, src });
    } catch (err) {
      showToast(err instanceof Error ? err.message : '사진을 열 수 없어요.');
    }
  };

  const handleCropConfirm = async (res: CroppedImageResult) => {
    if (!cropState) return;
    const slot = cropState.slot;
    setCropState(null);
    if (slot === 'scan') setScanPhoto(res);
    else setExpressPhoto(res);
    showToast('사진을 깔끔하게 잘라 넣었어요.');

    // Optional Supabase short-term photo backup (7~30d TTL) when logged in
    if (userEmail) {
      try {
        const uploaded = await uploadShortTermPhoto({
          caseId: activeCase.id,
          slot,
          base64: res.base64,
          mimeType: res.mimeType,
        });
        if (uploaded) {
          if (slot === 'express') setExpressPhotoExpiresAt(uploaded.expiresAt);
          updateActiveCase((prev) => ({
            ...prev,
            [slot]: { ...prev[slot], photoId: uploaded.id },
          }));
        }
      } catch {
        // Non-blocking: local RAM preview remains active
      }
    }
  };

  const handleRemovePhoto = async (slot: 'scan' | 'express') => {
    const pid = slot === 'scan' ? activeCase.scan.photoId : activeCase.express.photoId;
    if (slot === 'scan') setScanPhoto(null);
    else {
      setExpressPhoto(null);
      setExpressPhotoExpiresAt(null);
    }
    if (pid) {
      deleteShortTermPhoto(pid).catch(() => {});
      updateActiveCase((prev) => ({ ...prev, [slot]: { ...prev[slot], photoId: null } }));
    }
    showToast('사진을 즉시 삭제했어요.');
  };

  const handleStartFromHomeFile = async (file: File) => {
    const blank = createBlankCase(activeCase.unitId);
    blank.currentStage = 'express';
    setActiveCase(blank);
    setScanPhoto(null);
    setExpressPhoto(null);
    setNav('workspace');
    await handlePickPhoto('express', file);
  };

  const handleStartFullSample = () => {
    const sampleCase = createBlankCase(SAMPLE_CASE_DATA.unitId);
    sampleCase.title = '중1 정수와 유리수 진단 예시';
    sampleCase.studentLabel = '7번';
    sampleCase.schoolLevel = 'middle';
    sampleCase.standardIds = ['9수01-03', '9수01-04', '9수01-05'];
    sampleCase.scan = {
      problem: SAMPLE_CASE_DATA.problem,
      photoId: null,
      result: JSON.parse(JSON.stringify(SAMPLE_CASE_DATA.scan)),
      selectedIds: SAMPLE_CASE_DATA.scan.questions.map((q) => q.id),
      marks: { smp_scan_1: 's', smp_scan_2: 'x', smp_scan_3: 'o' },
      customQuestions: [],
      basicMode: false,
    };
    sampleCase.express = {
      problem: SAMPLE_CASE_DATA.problem,
      memo: SAMPLE_CASE_DATA.memo,
      photoId: null,
      result: JSON.parse(JSON.stringify(SAMPLE_CASE_DATA.express)),
      selectedIds: SAMPLE_CASE_DATA.express.questions.map((q) => q.id),
      customQuestions: [],
      manualMode: false,
      includeBasicItem: false,
    };
    sampleCase.feedback = {
      result: JSON.parse(JSON.stringify(SAMPLE_CASE_DATA.feedback)),
      teacherMessage: '부호 처리와 약분은 아주 정확했어요. 뒤집을 수만 확인하면 완벽해요!',
    };
    sampleCase.reflect = {
      originalProblem: SAMPLE_CASE_DATA.problem,
      difficulty: 'same',
      batchCount: 2,
      items: JSON.parse(JSON.stringify(SAMPLE_CASE_DATA.reconstructed)),
      selectedItemId: SAMPLE_CASE_DATA.reconstructed[0].id,
      focusedTypeId: null,
    };
    setActiveCase(sampleCase);
    persistCase(sampleCase);
    setNav('workspace');
    showToast('S·E·P·S 전체 체험 예시를 열었어요!');
  };

  const handleIssueStageReceipt = (stage: 'scan' | 'express' | 'feedback') => {
    if (!core) return;
    const unitMap = new Map(core.units.map((u) => [u.id, u]));
    const u = activeCase.unitId ? unitMap.get(activeCase.unitId) : null;
    const unitLabel = u ? `${u.gradeLabel} ${u.name}` : '-';

    if (stage === 'scan') {
      const r = activeCase.scan.result;
      if (!r) return;
      const items = r.questions
        .filter((q) => activeCase.scan.selectedIds.includes(q.id))
        .map((q) => {
          const qu = q.unitId ? unitMap.get(q.unitId) : null;
          return {
            id: q.id,
            text: haeyo(q.text),
            sub: [q.kind === '기초 문제' ? '가볍게 풀어 봐요' : '', qu ? `${qu.shortGrade} ${qu.name}` : '']
              .filter(Boolean)
              .join(' · '),
          };
        });
      activeCase.scan.customQuestions.forEach((c, i) => items.push({ id: `sc_${i}`, text: haeyo(c), sub: '선생님 질문' }));
      if (!items.length) {
        showToast('영수증에 넣을 질문을 하나 이상 체크해 주세요.');
        return;
      }
      const snap: ReceiptSnapshot = {
        serialNo: nextReceiptSerial('S'),
        stage: 'scan',
        issuedAt: formatNow(),
        studentLabel: activeCase.studentLabel,
        unitLabel,
        title: '질문 영수증',
        badgeText: 'S · 출발점 진단',
        badgeColor: '#2674e0',
        problemText: activeCase.scan.problem || undefined,
        prereqs: r.prereq.slice(0, 3).map((p) => {
          const pu = p.unitId ? unitMap.get(p.unitId) : null;
          return {
            grade: pu ? pu.shortGrade : '선수',
            concept: p.concept,
            detail: `${pu ? `${pu.name} · ` : ''}${p.why}`,
          };
        }),
        questions: items,
        totalCount: items.length,
        totalLabel: '질문',
      };
      const scanAnswers = r.questions.map((q) => q.answer).filter(Boolean);
      const scanLeak = assertStudentSafeSnapshot(snap, scanAnswers, activeCase.scan.problem);
      if (scanLeak && !window.confirm(`정답 노출 주의: ${scanLeak}\n그래도 학생용 영수증을 열까요?`)) {
        return;
      }
      setReceiptSnapshot(snap);
      return;
    }

    if (stage === 'express') {
      const r = activeCase.express.result;
      if (!r) return;
      const items = r.questions
        .filter((q) => activeCase.express.selectedIds.includes(q.id))
        .map((q) => {
          const qu = q.unitId ? unitMap.get(q.unitId) : null;
          return {
            id: q.id,
            text: haeyo(q.text),
            sub: /초점/.test(q.kind)
              ? '틀린 곳 다시 살펴보기'
              : qu
                ? `전에 배운 내용 · ${qu.gradeLabel} ${qu.name}`
                : '',
          };
        });
      activeCase.express.customQuestions.forEach((c, i) => items.push({ id: `ec_${i}`, text: haeyo(c), sub: '선생님 질문' }));
      if (activeCase.express.includeBasicItem && r.basicItem?.text) {
        items.push({ id: 'ex_basic', text: haeyo(r.basicItem.text), sub: '가볍게 풀어 봐요' });
      }
      if (!items.length) {
        showToast('영수증에 넣을 질문을 하나 이상 체크해 주세요.');
        return;
      }
      const st = RESULT_STYLES[r.result] || RESULT_STYLES['오답'];
      const ru = r.rootUnitId ? unitMap.get(r.rootUnitId) : null;
      const snap: ReceiptSnapshot = {
        serialNo: nextReceiptSerial('E'),
        stage: 'express',
        issuedAt: formatNow(),
        studentLabel: activeCase.studentLabel,
        unitLabel,
        title: '질문 영수증',
        badgeText: 'E · 사고 드러내기',
        badgeColor: '#0f8a5f',
        resultBadge: st,
        lookHere: r.analysis
          ? {
              heading: r.result === '정답' ? '잘한 점' : '어디가 달라졌을까요?',
              text: r.analysis,
              color: st.color,
              bg: st.bg,
            }
          : undefined,
        reviewUnitLabel: ru && r.result !== '정답' ? `${ru.gradeLabel} ${ru.name}` : undefined,
        questions: items,
        totalCount: items.length,
        totalLabel: '질문',
      };
      const exAnswers = [r.correctAnswer, ...r.questions.map((q) => q.answer)].filter(Boolean);
      const exLeak = assertStudentSafeSnapshot(snap, exAnswers, activeCase.express.problem);
      if (exLeak && !window.confirm(`정답 노출 주의: ${exLeak}\n그래도 학생용 영수증을 열까요?`)) {
        return;
      }
      setReceiptSnapshot(snap);
      return;
    }

    if (stage === 'feedback') {
      const r = activeCase.feedback.result;
      if (!r || (!r.strategies.length && !activeCase.feedback.teacherMessage)) {
        showToast('영수증에 넣을 해결 전략을 하나 이상 추가해 주세요.');
        return;
      }
      const snap: ReceiptSnapshot = {
        serialNo: nextReceiptSerial('P'),
        stage: 'feedback',
        issuedAt: formatNow(),
        studentLabel: activeCase.studentLabel,
        unitLabel,
        title: '질문 영수증',
        badgeText: 'P · 맞춤 피드백',
        badgeColor: '#c85a17',
        strategies: r.strategies,
        teacherMessage: activeCase.feedback.teacherMessage || undefined,
        totalCount: r.strategies.length,
        totalLabel: '전략',
      };
      const fbAnswers = activeCase.express.result?.correctAnswer ? [activeCase.express.result.correctAnswer] : [];
      const fbLeak = assertStudentSafeSnapshot(snap, fbAnswers, activeCase.express.problem);
      if (fbLeak && !window.confirm(`정답 노출 주의: ${fbLeak}\n그래도 학생용 영수증을 열까요?`)) {
        return;
      }
      setReceiptSnapshot(snap);
    }
  };

  const handleIssueVariantReceipt = (item: ReconstructedItem) => {
    if (!core) return;
    const u = activeCase.unitId ? core.units.find((x) => x.id === activeCase.unitId) : null;
    const diffLabel =
      item.difficulty === 'same' ? '동형 문제' : item.difficulty === 'similar' ? '유사 변형 문제' : '심화 응용 문제';
    const snap: ReceiptSnapshot = {
      serialNo: nextReceiptSerial('R'),
      stage: 'reflect',
      issuedAt: formatNow(),
      studentLabel: activeCase.studentLabel,
      unitLabel: u ? `${u.gradeLabel} ${u.name}` : '-',
      title: '질문 영수증',
      badgeText: 'S · 메타인지 성찰',
      badgeColor: '#9f2c6c',
      reconstructedItem: {
        title: item.title,
        difficultyLabel: diffLabel,
        originalProblem: item.originalProblem,
        prompt: item.prompt,
        choices: item.choices,
        hint: item.hint,
        figure: item.figure,
        figureText: item.figureText,
      },
      teacherMessage: '혼자 끝까지 풀 수 있다면, 이 개념을 정말 이해한 거예요!',
      totalCount: 1,
      totalLabel: '문항',
    };
    const variantAnswers = [item.answer.canonical, ...(item.answer.acceptable || [])].filter(Boolean);
    const varLeak = assertStudentSafeSnapshot(snap, variantAnswers, item.prompt);
    if (varLeak && !window.confirm(`정답 노출 주의: ${varLeak}\n그래도 학생용 영수증을 열까요?`)) {
      return;
    }
    setReceiptSnapshot(snap);
  };

  const activeTierLabel =
    aiStatus.activeTier === 1
      ? 'Tier 1 · Claude 크레딧'
      : aiStatus.activeTier === 2
        ? 'Tier 2 · Vertex Gemini Neon'
        : aiStatus.activeTier === 3
          ? 'Tier 3 · 개인 API 키'
          : '오프라인 / 키 설정 필요';

  return (
    <>
      {/* 배움잇다 사이드바 / 모바일 하단 탭바 */}
      <aside className="sidebar" aria-label="앱 탐색">
        <button type="button" className="brand" onClick={() => setNav('home')}>
          <img src="/icon.svg" alt="" width={36} height={36} />
          <span>
            배움잇다
            <small>H-STEPS QUESTION RECEIPT</small>
          </span>
        </button>

        <div className="workspace-label">교사의 배움 연결 공간</div>
        <nav className="main-nav" aria-label="주 메뉴">
          <button type="button" aria-current={nav === 'home' ? 'page' : undefined} onClick={() => setNav('home')}>
            <Home size={20} />
            <span>홈</span>
          </button>
          <button
            type="button"
            aria-current={nav === 'workspace' ? 'page' : undefined}
            onClick={() => setNav('workspace')}
          >
            <ClipboardList size={20} />
            <span>H-STEPS 진단</span>
          </button>
          <button type="button" aria-current={nav === 'cases' ? 'page' : undefined} onClick={() => setNav('cases')}>
            <FolderClock size={20} />
            <span>기록 · 검토큐</span>
            {reviewQueueCount > 0 && <span className="nav-badge">{reviewQueueCount}</span>}
          </button>
          <button
            type="button"
            aria-current={nav === 'curriculum' ? 'page' : undefined}
            onClick={() => setNav('curriculum')}
          >
            <Compass size={20} />
            <span>교육과정 · 계통도</span>
          </button>
          <button
            type="button"
            aria-current={nav === 'settings' ? 'page' : undefined}
            onClick={() => setNav('settings')}
          >
            <Settings size={20} />
            <span>설정 · AI키</span>
          </button>
        </nav>

        <div className="sidebar-note">
          <span className="eyebrow">HUMAN-IN-THE-LOOP</span>
          <p>이해한 것에서 출발해,<br />다음 배움으로 잇습니다.</p>
          <small>AI가 분석·제안하고,<br />선생님이 확인·결정합니다.</small>
        </div>

        <div className="sidebar-footer">
          <button type="button" className="tier-chip" onClick={() => setNav('settings')}>
            <span className={`tier-dot ${aiStatus.activeTier ? `t${aiStatus.activeTier}` : ''}`} />
            <span>{activeTierLabel}</span>
          </button>
          <span style={{ paddingLeft: 4 }}>
            {userEmail ? userEmail : '로컬 체험 모드 · 로그인 시 DB 동기화'}
          </span>
        </div>
      </aside>

      {/* 메인 셸 */}
      <div className="app-shell">
        <header className="topbar">
          <div className="topbar-left">
            <span className="topbar-title">
              초·중·고 2022 개정 435 성취기준 · 13,002 검증 세부유형 기반 교사 워크스페이스
            </span>
          </div>
          <div className="topbar-right">
            <div className="student-pill" title="실명 대신 번호나 별칭을 쓰세요. AI에는 전송하지 않습니다.">
              <label htmlFor="globalStudentLabel">학생</label>
              <input
                id="globalStudentLabel"
                type="text"
                value={activeCase.studentLabel}
                onChange={(e) => updateActiveCase((prev) => ({ ...prev, studentLabel: e.target.value }))}
                placeholder="예: 7번"
                autoComplete="off"
              />
            </div>
            <button type="button" className="sm" onClick={() => setNav('settings')}>
              <span className={`tier-dot ${aiStatus.activeTier ? `t${aiStatus.activeTier}` : ''}`} />
              <span>{activeTierLabel}</span>
            </button>
          </div>
        </header>

        <main className="main-content">
          {!core ? (
            <div className="card" style={{ textAlign: 'center', padding: 48 }}>
              초·중·고 교육과정과 검증 세부유형 데이터를 불러오고 있어요…
            </div>
          ) : (
            <>
              {nav === 'home' && (
                <HomeView
                  core={core}
                  cases={cases}
                  onStartFromFile={handleStartFromHomeFile}
                  onStartDirect={() => {
                    setActiveCase(createBlankCase(activeCase.unitId));
                    setNav('workspace');
                  }}
                  onStartSample={handleStartFullSample}
                  onOpenCase={(c, stage) => {
                    setActiveCase(stage ? { ...c, currentStage: stage } : c);
                    setNav('workspace');
                  }}
                  onGoCases={() => setNav('cases')}
                />
              )}

              {nav === 'workspace' && (
                <WorkspaceFlow
                  core={core}
                  studentCase={activeCase}
                  scanPhoto={scanPhoto}
                  expressPhoto={expressPhoto}
                  expressPhotoExpiresAt={expressPhotoExpiresAt}
                  onPickPhoto={handlePickPhoto}
                  onRecropPhoto={(slot) => {
                    const p = slot === 'scan' ? scanPhoto : expressPhoto;
                    if (p?.originalUrl) setCropState({ slot, src: p.originalUrl });
                  }}
                  onRemovePhoto={handleRemovePhoto}
                  onUpdateCase={updateActiveCase}
                  onSelectUnit={handleSelectUnit}
                  onOpenUnitPicker={() => setUnitModalOpen(true)}
                  onResetNextStudent={() => {
                    if (!window.confirm('현재 사례를 저장하고, 같은 단원으로 다음 학생 진단을 시작할까요?')) return;
                    persistCase(activeCase);
                    const next = createBlankCase(activeCase.unitId);
                    next.schoolLevel = activeCase.schoolLevel;
                    next.standardIds = activeCase.standardIds;
                    setActiveCase(next);
                    setScanPhoto(null);
                    setExpressPhoto(null);
                    setExpressPhotoExpiresAt(null);
                    showToast('다음 학생 진단을 시작해요. 단원은 그대로 유지했습니다.');
                  }}
                  onIssueStageReceipt={handleIssueStageReceipt}
                  onIssueVariantReceipt={handleIssueVariantReceipt}
                  onPersonalKeyRequired={(tiers, msg) => setPersonalKeyPrompt({ tiers, msg })}
                  onToast={showToast}
                />
              )}

              {nav === 'cases' && (
                <CasesView
                  core={core}
                  cases={cases}
                  onOpenCase={(c, stage) => {
                    setActiveCase(stage ? { ...c, currentStage: stage } : c);
                    setNav('workspace');
                  }}
                  onCreateNewCase={() => {
                    setActiveCase(createBlankCase(activeCase.unitId));
                    setNav('workspace');
                  }}
                  onUpdateCaseById={updateCaseById}
                  onDeleteCase={(id) => {
                    deleteCaseRecord(id);
                    setCases((prev) => prev.filter((x) => x.id !== id));
                    showToast('사례를 삭제했어요.');
                  }}
                />
              )}

              {nav === 'curriculum' && (
                <div>
                  <div className="workspace-heading">
                    <span className="workspace-eyebrow">2022 개정 초·중·고 수학 교육과정</span>
                    <h1>선행·후속 배움 계통도</h1>
                    <p>
                      {core.counts.courses}개 과목 · {core.counts.standards}개 공식 성취기준 ·{' '}
                      {core.counts.typesTotal.toLocaleString()}개 세부유형 ·{' '}
                      {core.counts.verifiedLinksTotal.toLocaleString()}개 검증 선행연결을 탐색하세요.
                    </p>
                  </div>
                  <div className="row" style={{ marginBottom: 14 }}>
                    <button type="button" className="primary sm" onClick={() => setUnitModalOpen(true)}>
                      단원 선택 / 변경
                    </button>
                  </div>
                  <LineageMap
                    core={core}
                    unitId={activeCase.unitId || 'm1_int'}
                    onSelectUnit={(u) => {
                      handleSelectUnit(u);
                    }}
                  />
                </div>
              )}

              {nav === 'settings' && (
                <SettingsView
                  aiStatus={aiStatus}
                  userEmail={userEmail}
                  photoRetentionDays={photoRetentionDays}
                  onChangeRetentionLocal={setPhotoRetentionDays}
                  onRefreshStatus={refreshStatus}
                  onToast={showToast}
                />
              )}
            </>
          )}
        </main>
      </div>

      {/* 모달들 */}
      <CurriculumModal
        open={unitModalOpen}
        core={core}
        selectedUnitId={activeCase.unitId}
        onSelect={handleSelectUnit}
        onClose={() => setUnitModalOpen(false)}
      />

      <ImageCropModal
        src={cropState?.src || null}
        onConfirm={handleCropConfirm}
        onCancel={() => setCropState(null)}
      />

      <ReceiptModal
        snapshot={receiptSnapshot}
        caseId={activeCase.id}
        onClose={() => setReceiptSnapshot(null)}
        onToast={showToast}
      />

      {/* Tier 3 개인 API 키 안내 모달 (Tier 1 Claude & Tier 2 Vertex 모두 소진 시) */}
      {personalKeyPrompt && (
        <div className="modal-bg" onClick={(e) => e.target === e.currentTarget && setPersonalKeyPrompt(null)}>
          <div className="modal-box" style={{ width: 'min(520px, 100%)' }}>
            <div className="modal-head">
              <h3><KeyRound size={18} style={{ verticalAlign: -3, marginRight: 6 }} />개인 API 키 연결 필요</h3>
              <button type="button" className="ghost sm" onClick={() => setPersonalKeyPrompt(null)}>닫기</button>
            </div>
            <div className="modal-body">
              <p style={{ marginTop: 0 }}>{personalKeyPrompt.msg}</p>
              {personalKeyPrompt.tiers.length > 0 && (
                <div className="q-guide">
                  <strong>자동 전환 점검 내역:</strong>
                  <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                    {personalKeyPrompt.tiers.map((t, i) => <li key={i}>{t}</li>)}
                  </ul>
                </div>
              )}
            </div>
            <div className="modal-foot">
              <button type="button" onClick={() => setPersonalKeyPrompt(null)}>
                AI 없이 기본 모드 쓰기
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => {
                  setPersonalKeyPrompt(null);
                  setNav('settings');
                }}
              >
                설정에서 개인 키 등록하기 →
              </button>
            </div>
          </div>
        </div>
      )}

      {toastMsg && <div className="toast" role="status" aria-live="polite">{toastMsg}</div>}
    </>
  );
}
