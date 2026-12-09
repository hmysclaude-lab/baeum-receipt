import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ClipboardList,
  Compass,
  FolderClock,
  Home,
  KeyRound,
  LogIn,
  Settings,
  ShieldAlert,
  UserCheck,
} from 'lucide-react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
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
import {
  consumeOAuthErrorFromUrl,
  getSupabase,
  isSupabaseConfigured,
  startGoogleSignIn,
} from './lib/supabase.ts';
import { HomeView } from './components/HomeView.tsx';
import { WorkspaceFlow } from './components/hsteps/WorkspaceFlow.tsx';
import { CasesView } from './components/CasesView.tsx';
import { LineageMap } from './components/LineageMap.tsx';
import { SettingsView } from './components/SettingsView.tsx';
import { CurriculumModal } from './components/CurriculumModal.tsx';
import { ImageCropModal, readFileAsDataUrl, type CroppedImageResult } from './components/ImageCropModal.tsx';
import { ReceiptModal } from './components/ReceiptModal.tsx';
import { PublicReceiptPage } from './components/PublicReceiptPage.tsx';
import { PublicPrivacyPage } from './components/PublicPrivacyPage.tsx';

type NavTab = 'home' | 'workspace' | 'cases' | 'curriculum' | 'settings';

const DEFAULT_AI_STATUS: AiProviderStatus = {
  mode: 'local-offline',
  authState: 'signed_out',
  tier1Claude: { configured: false, available: false, model: 'claude-opus-5-5' },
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
  const pathname = window.location.pathname;

  // Public privacy policy page linked from Google OAuth consent screen
  if (pathname === '/privacy') {
    return <PublicPrivacyPage />;
  }

  // Public student receipt route `/r/:token` (strict 32-hex)
  const publicToken = useMemo(() => {
    const m = /^\/r\/([a-f0-9]{32})$/i.exec(pathname);
    return m ? m[1] : null;
  }, [pathname]);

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
  const [oauthError, setOauthError] = useState<string | null>(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
  }, []);

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [nav]);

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
    const callbackError = consumeOAuthErrorFromUrl();
    if (callbackError) {
      setOauthError(callbackError.message);
    }

    const onPageShow = () => setAuthBusy(false);
    window.addEventListener('pageshow', onPageShow);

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
          setAiStatus({ ...DEFAULT_AI_STATUS, authState: 'signed_out' });
        } else if (event === 'SIGNED_IN') {
          setOauthError(null);
        }
        setUserEmail(session?.user?.email || null);
        loadCases().then((list) => setCases(list));
        refreshStatus();
      });
      return () => {
        window.removeEventListener('pageshow', onPageShow);
        sub.subscription.unsubscribe();
      };
    }
    return () => window.removeEventListener('pageshow', onPageShow);
  }, [refreshStatus, showToast]);

  const handleQuickGoogleLogin = useCallback(async () => {
    if (!isSupabaseConfigured) {
      setNav('settings');
      showToast('Supabase 설정이 연결되면 Google 로그인이 활성화됩니다.');
      return;
    }
    setAuthBusy(true);
    const res = await startGoogleSignIn();
    if (!res.ok) {
      setAuthBusy(false);
      if (res.reason === 'in_app_browser') {
        setOauthError(res.message);
      } else {
        showToast(res.message);
      }
      return;
    }
    // Reset busy state if navigation is blocked or user returns without full reload
    window.setTimeout(() => setAuthBusy(false), 6000);
  }, [showToast]);

  const handleSignOut = useCallback(async () => {
    const sb = getSupabase();
    if (sb) await sb.auth.signOut();
    clearLocalStudentCache();
    setUserEmail(null);
    setAiStatus({ ...DEFAULT_AI_STATUS, authState: 'signed_out' });
    showToast('로그아웃하고 이 기기의 임시 학생 캐시를 비웠습니다.');
  }, [showToast]);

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
    showToast(`${u.gradeLabel} ${u.name} 단원을 선택했습니다.`);
  };

  const handlePickPhoto = async (slot: 'scan' | 'express', file: File) => {
    try {
      const src = await readFileAsDataUrl(file);
      setCropState({ slot, src });
    } catch (err) {
      showToast(err instanceof Error ? err.message : '사진을 열 수 없습니다.');
    }
  };

  const handleCropConfirm = async (res: CroppedImageResult) => {
    if (!cropState) return;
    const slot = cropState.slot;
    setCropState(null);
    if (slot === 'scan') setScanPhoto(res);
    else setExpressPhoto(res);
    showToast('사진 영역을 적용했습니다.');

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
    showToast('사진을 삭제했습니다.');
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
      teacherMessage: '부호 처리와 약분은 아주 정확했어요. 뒤집을 수만 확인하면 완벽해요.',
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
    showToast('중1 유리수 전체 예시를 열었습니다.');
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
        showToast('영수증에 넣을 질문을 하나 이상 선택해 주세요.');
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
        badgeColor: '#1d56b8',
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
        showToast('영수증에 넣을 질문을 하나 이상 선택해 주세요.');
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
        badgeColor: '#146c43',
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
        badgeColor: '#9a4a06',
        strategies: r.strategies.map(({ name, how }) => ({ name, how })),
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
      badgeColor: '#1d56b8',
      reconstructedItem: {
        title: item.title,
        difficultyLabel: diffLabel,
        originalProblem: item.originalProblem,
        prompt: item.prompt,
        choices: item.choices?.map(({ id, text }) => ({ id, text })),
        hint: item.hint,
        figure: item.figure,
        figureText: item.figureText,
      },
      teacherMessage: '혼자 끝까지 풀 수 있다면, 이 개념을 정말 이해한 거예요.',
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
      ? 'Claude Opus 5.5'
      : aiStatus.activeTier === 2
        ? 'Vertex Gemini Neon'
        : aiStatus.activeTier === 3
          ? '개인 API 키'
          : '오프라인 · 키 설정';

  const activeTierShortLabel =
    aiStatus.activeTier === 1
      ? 'Opus 5.5'
      : aiStatus.activeTier === 2
        ? 'Gemini'
        : aiStatus.activeTier === 3
          ? '개인 키'
          : 'AI 설정';

  const isUnauthorizedAccount = Boolean(userEmail && aiStatus.authState === 'unauthorized');

  return (
    <>
      {/* 데스크톱 사이드바 / 태블릿 레일 / 모바일 하단 5탭 네비게이션 */}
      <aside className="sidebar" aria-label="앱 탐색">
        <button type="button" className="brand-btn" onClick={() => setNav('home')}>
          <img src="/icon.svg" alt="" width={34} height={34} />
          <span>
            <span className="brand-name">배움잇다</span>
            <span className="brand-sub">질문 영수증</span>
          </span>
        </button>

        <nav className="main-nav" aria-label="주 메뉴">
          <button
            type="button"
            className="nav-item"
            aria-current={nav === 'home' ? 'page' : undefined}
            onClick={() => setNav('home')}
          >
            <Home size={20} aria-hidden="true" />
            <span className="nav-label-full">홈</span>
            <span className="nav-label-short">홈</span>
          </button>
          <button
            type="button"
            className="nav-item"
            aria-current={nav === 'workspace' ? 'page' : undefined}
            onClick={() => setNav('workspace')}
          >
            <ClipboardList size={20} aria-hidden="true" />
            <span className="nav-label-full">H-STEPS 진단</span>
            <span className="nav-label-short">진단</span>
          </button>
          <button
            type="button"
            className="nav-item"
            aria-current={nav === 'cases' ? 'page' : undefined}
            onClick={() => setNav('cases')}
          >
            <FolderClock size={20} aria-hidden="true" />
            <span className="nav-label-full">기록 · 검토큐</span>
            <span className="nav-label-short">기록</span>
            {reviewQueueCount > 0 && <span className="nav-badge" aria-label={`검토 필요 ${reviewQueueCount}건`}>{reviewQueueCount}</span>}
          </button>
          <button
            type="button"
            className="nav-item"
            aria-current={nav === 'curriculum' ? 'page' : undefined}
            onClick={() => setNav('curriculum')}
          >
            <Compass size={20} aria-hidden="true" />
            <span className="nav-label-full">교육과정 계통도</span>
            <span className="nav-label-short">계통도</span>
          </button>
          <button
            type="button"
            className="nav-item"
            aria-current={nav === 'settings' ? 'page' : undefined}
            onClick={() => setNav('settings')}
          >
            <Settings size={20} aria-hidden="true" />
            <span className="nav-label-full">설정 · AI 키</span>
            <span className="nav-label-short">설정</span>
          </button>
        </nav>

        <div className="sidebar-note">
          <p>이해한 것에서 출발해 다음 배움으로 잇습니다.</p>
          <small>AI가 분석과 질문을 제안하고, 선생님이 확인해 결정합니다.</small>
        </div>

        <div className="sidebar-account">
          {userEmail
            ? `${userEmail}${
                isUnauthorizedAccount ? ' (미승인)' : aiStatus.userRole === 'master' ? ' (마스터)' : ''
              }`
            : '로컬 체험 모드 · 로그인 시 DB 동기화'}
        </div>
      </aside>

      {/* 메인 셸 */}
      <div className="app-shell">
        <header className="topbar">
          <button type="button" className="topbar-brand-mobile" onClick={() => setNav('home')}>
            <img src="/icon.svg" alt="" width={28} height={28} />
            <span>배움잇다</span>
          </button>

          <div className="topbar-left">
            <span className="topbar-title">
              {core
                ? `2022 개정 ${core.counts.standards} 성취기준 · ${core.counts.typesTotal.toLocaleString()} 검증 세부유형 교사 워크스페이스`
                : '2022 개정 초·중·고 수학 교사 워크스페이스'}
            </span>
          </div>

          <div className="topbar-right">
            <div className="student-field" title="실명 대신 번호나 별칭을 적으세요. AI에는 전송하지 않습니다.">
              <label htmlFor="globalStudentLabel">학생</label>
              <input
                id="globalStudentLabel"
                type="text"
                value={activeCase.studentLabel}
                onChange={(e) => updateActiveCase((prev) => ({ ...prev, studentLabel: e.target.value }))}
                placeholder="예: 7번"
                aria-label="학생 번호 또는 별칭"
                autoComplete="off"
              />
            </div>
            {!userEmail ? (
              <button
                type="button"
                className="auth-quick-btn is-primary"
                disabled={authBusy}
                onClick={handleQuickGoogleLogin}
                aria-label="Google 계정으로 교사 로그인"
              >
                <LogIn size={15} aria-hidden="true" />
                <span className="auth-label-full">{authBusy ? '이동 중...' : 'Google 로그인'}</span>
                <span className="auth-label-short">{authBusy ? '이동' : '로그인'}</span>
              </button>
            ) : isUnauthorizedAccount ? (
              <button
                type="button"
                className="auth-quick-btn is-warning"
                onClick={() => setNav('settings')}
                aria-label={`미승인 계정 ${userEmail} 설정 보기`}
              >
                <ShieldAlert size={15} aria-hidden="true" />
                <span className="auth-label-full">미승인 계정</span>
                <span className="auth-label-short">미승인</span>
              </button>
            ) : (
              <button
                type="button"
                className="auth-quick-btn is-authed"
                onClick={() => setNav('settings')}
                aria-label={`로그인 계정 ${userEmail} 설정 보기`}
              >
                <UserCheck size={15} aria-hidden="true" />
                <span className="auth-label-full">{aiStatus.userRole === 'master' ? '마스터' : '교사 계정'}</span>
                <span className="auth-label-short">{aiStatus.userRole === 'master' ? '마스터' : '교사'}</span>
              </button>
            )}
            <button type="button" className="tier-status-btn" onClick={() => setNav('settings')}>
              <span className={`tier-dot ${aiStatus.activeTier ? `t${aiStatus.activeTier}` : ''}`} aria-hidden="true" />
              <span className="tier-status-label tier-label-full">{activeTierLabel}</span>
              <span className="tier-status-label tier-label-short">{activeTierShortLabel}</span>
            </button>
          </div>
        </header>

        <main className="main-content">
          {(oauthError || isUnauthorizedAccount) && (
            <div className="auth-banner-stack">
              {oauthError && (
                <Banner
                  status="error"
                  role="alert"
                  title="Google 로그인을 완료하지 못했습니다"
                  description={oauthError}
                  isDismissable
                  dismissLabel="로그인 오류 닫기"
                  onDismiss={() => setOauthError(null)}
                />
              )}
              {isUnauthorizedAccount && userEmail && (
                <Banner
                  status="warning"
                  role="alert"
                  title="승인 대기 중인 Google 계정입니다"
                  description={`현재 로그인된 계정(${userEmail})은 아직 승인된 교사 목록에 없습니다. 관리자에게 승인을 요청하거나 승인된 Google 계정으로 전환해 주세요.`}
                  endContent={
                    <div className="auth-banner-actions">
                      <Button
                        label="다른 계정으로 로그인"
                        variant="primary"
                        size="md"
                        isLoading={authBusy}
                        onClick={handleQuickGoogleLogin}
                      />
                      <Button label="로그아웃" variant="secondary" size="md" onClick={handleSignOut} />
                    </div>
                  }
                />
              )}
            </div>
          )}
          {!core ? (
            <div className="card" style={{ textAlign: 'center', padding: 44 }} role="status">
              초·중·고 교육과정과 검증 세부유형 데이터를 불러오는 중입니다.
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
                    showToast('다음 학생 진단을 시작했습니다. 단원은 그대로 유지했습니다.');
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
                    showToast('사례를 삭제했습니다.');
                  }}
                />
              )}

              {nav === 'curriculum' && (
                <section aria-labelledby="curriculum-heading">
                  <div className="workspace-heading">
                    <h1 id="curriculum-heading">초·중·고 선행·후속 배움 계통도</h1>
                    <p>
                      2022 개정 {core.counts.courses}개 과목, {core.counts.standards}개 공식 성취기준,{' '}
                      {core.counts.typesTotal.toLocaleString()}개 세부유형,{' '}
                      {core.counts.verifiedLinksTotal.toLocaleString()}개 검증 선행연결을 탐색합니다.
                    </p>
                  </div>
                  <div className="row" style={{ marginBottom: 14 }}>
                    <Button
                      label="단원 선택 및 변경"
                      variant="primary"
                      size="lg"
                      onClick={() => setUnitModalOpen(true)}
                    />
                  </div>
                  <LineageMap
                    core={core}
                    unitId={activeCase.unitId || 'm1_int'}
                    onSelectUnit={(u) => {
                      handleSelectUnit(u);
                    }}
                  />
                </section>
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

      {/* 모달들 (Escape 닫기 완비) */}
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

      {/* Astryx Dialog: Tier 3 개인 API 키 안내 */}
      <Dialog
        isOpen={Boolean(personalKeyPrompt)}
        onOpenChange={(open) => {
          if (!open) setPersonalKeyPrompt(null);
        }}
        width={520}
        purpose="info"
      >
        <DialogHeader
          title="개인 API 키 연결 필요"
          subtitle="공용 크레딧이 모두 사용되었거나 연결되지 않았습니다."
          onOpenChange={(open) => {
            if (!open) setPersonalKeyPrompt(null);
          }}
        />
        <div style={{ padding: '16px 20px' }}>
          <p style={{ marginTop: 0 }}>{personalKeyPrompt?.msg}</p>
          {personalKeyPrompt && personalKeyPrompt.tiers.length > 0 && (
            <div className="q-guide">
              <strong>자동 전환 점검 내역</strong>
              <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                {personalKeyPrompt.tiers.map((t, i) => (
                  <li key={i}>{t}</li>
                ))}
              </ul>
            </div>
          )}
          <div className="row" style={{ justifyContent: 'flex-end', marginTop: 18 }}>
            <Button
              label="AI 없이 기본 모드 쓰기"
              variant="secondary"
              size="lg"
              onClick={() => setPersonalKeyPrompt(null)}
            />
            <Button
              label="설정에서 개인 키 등록"
              variant="primary"
              size="lg"
              icon={<KeyRound size={16} />}
              onClick={() => {
                setPersonalKeyPrompt(null);
                setNav('settings');
              }}
            />
          </div>
        </div>
      </Dialog>

      {toastMsg && (
        <div className="toast" role="status" aria-live="polite">
          {toastMsg}
        </div>
      )}
    </>
  );
}
