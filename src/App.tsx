import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ClipboardList,
  Compass,
  ExternalLink,
  FolderClock,
  Home,
  Inbox,
  KeyRound,
  LogIn,
  LogOut,
  Settings,
  ShieldAlert,
  Sparkles,
  UserCheck,
  X,
} from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { useMediaQuery } from '@astryxdesign/core/hooks';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import type {
  AiProviderStatus,
  CurriculumCoreData,
  CurriculumUnit,
  PreferredAiProvider,
  ReceiptSnapshot,
  ReconstructedItem,
  StudentCase,
  TeacherPreferences,
} from './types/domain.ts';
import {
  CLAUDE_MODEL_PRESETS,
  DEFAULT_TEACHING_LINK_LABEL,
  DEFAULT_TEACHING_LINK_URL,
  GEMINI_MODEL_PRESETS,
  sanitizeTeachingLinkLabel,
  sanitizeTeachingLinkUrl,
} from './lib/modelCatalog.ts';
import { getCurriculumIndex, loadCurriculumCore } from './lib/curriculum.ts';
import { receiptItemFromVariant } from './lib/variant.ts';
import { resolveCoreProblem } from './lib/coreProblem.ts';
import { accessStateMessage, accessStateTitle } from './lib/access.ts';
import {
  clearLocalStudentCache,
  deleteShortTermPhoto,
  fetchAiStatus,
  fetchMembers,
  nextReceiptSerial,
  saveTeacherPreferences,
  uploadShortTermPhoto,
} from './lib/api.ts';
import { AiJobNotifications } from './components/AiJobNotifications.tsx';
import { configureAiJobClient, trackAiPhotoUpload } from './lib/aiJobClient.ts';
import type { RecoveredRevision } from './lib/aiJobApply.ts';
import { useCaseStore } from './hooks/useCaseStore.ts';
import { computeReviewReasons } from './lib/reviewQueue.ts';
import { createBlankCase, haeyo, RESULT_STYLES, SAMPLE_CASE_DATA } from './lib/offlineHsteps.ts';
import { assertStudentSafeSnapshot } from './lib/figure/variantFigureGuard.ts';
import {
  consumeOAuthErrorFromUrl,
  getSupabase,
  isEmbeddedInAppBrowser,
  isSupabaseConfigured,
  signOutThisDevice,
  startGoogleSignIn,
} from './lib/supabase.ts';
import { HomeView } from './components/HomeView.tsx';
import { WorkspaceFlow } from './components/hsteps/WorkspaceFlow.tsx';
import { CasesView } from './components/CasesView.tsx';
import { LineageMap } from './components/LineageMap.tsx';
import { SettingsView } from './components/SettingsView.tsx';
import { MemberApprovalPanel } from './components/MemberApprovalPanel.tsx';
import { CurriculumModal } from './components/CurriculumModal.tsx';
import { ImageCropModal, readFileAsDataUrl, type CroppedImageResult } from './components/ImageCropModal.tsx';
import { ReceiptModal } from './components/ReceiptModal.tsx';
import { PublicReceiptPage } from './components/PublicReceiptPage.tsx';
import { PublicPrivacyPage } from './components/PublicPrivacyPage.tsx';
import { UpdatesPage } from './components/UpdatesPage.tsx';
import { SubmissionsView } from './components/live/SubmissionsView.tsx';
import { TeacherLiveView } from './components/live/TeacherLiveView.tsx';
import { CaseSolutionsView, computeSharedNoteLabel } from './components/live/CaseSolutionsView.tsx';
import { buildReceiptAnswerKey } from './lib/live/answerKey.ts';
import type { ReceiptAnswerKey } from './lib/live/protocol.ts';
import { fetchSubmissions, type SubmissionSummary } from './lib/liveApi.ts';
import { fetchAtiSettings, type AtiSettings } from './lib/atiApi.ts';

type NavTab =
  | 'home'
  | 'workspace'
  | 'submissions'
  | 'cases'
  | 'curriculum'
  | 'approvals'
  | 'updates'
  | 'settings';

const LOCAL_TEACHING_LINK_KEY = 'baeum_receipt_teaching_link_v1';
const LOCAL_REVEAL_DEFAULT_KEY = 'baeum_receipt_reveal_default_v1';

const DEFAULT_PREFERENCES: TeacherPreferences = {
  preferredProvider: 'auto',
  preferredClaudeModel: null,
  preferredGeminiModel: null,
  allowFallback: true,
  teachingLinkUrl: DEFAULT_TEACHING_LINK_URL,
  teachingLinkLabel: DEFAULT_TEACHING_LINK_LABEL,
  revealAnswersDefault: false,
  personalKeyFirst: false,
};

function readLocalRevealDefault(): boolean {
  try {
    return localStorage.getItem(LOCAL_REVEAL_DEFAULT_KEY) === 'true';
  } catch {
    return false;
  }
}

function writeLocalRevealDefault(value: boolean): void {
  try {
    localStorage.setItem(LOCAL_REVEAL_DEFAULT_KEY, value ? 'true' : 'false');
  } catch {
    // ignore storage errors
  }
}

function readLocalTeachingLink(): { url: string; label: string } {
  try {
    const raw = localStorage.getItem(LOCAL_TEACHING_LINK_KEY);
    if (!raw) return { url: DEFAULT_TEACHING_LINK_URL, label: DEFAULT_TEACHING_LINK_LABEL };
    const parsed = JSON.parse(raw) as { url?: unknown; label?: unknown };
    return {
      url: sanitizeTeachingLinkUrl(parsed.url) || DEFAULT_TEACHING_LINK_URL,
      label: sanitizeTeachingLinkLabel(parsed.label),
    };
  } catch {
    return { url: DEFAULT_TEACHING_LINK_URL, label: DEFAULT_TEACHING_LINK_LABEL };
  }
}

function writeLocalTeachingLink(url: string, label: string): void {
  try {
    localStorage.setItem(LOCAL_TEACHING_LINK_KEY, JSON.stringify({ url, label }));
  } catch {
    // ignore storage errors
  }
}

const DEFAULT_AI_STATUS: AiProviderStatus = {
  mode: 'local-offline',
  authState: 'signed_out',
  preferences: DEFAULT_PREFERENCES,
  tier1Claude: { configured: false, available: false, model: 'claude-opus-5-5' },
  tier2Vertex: {
    configured: false,
    available: false,
    model: 'gemini-4-neon',
    thinkingLevel: 'XHIGH',
    fallbackModel: 'gemini-4-hydrogen',
  },
  tier3PersonalKey: { anthropicSaved: false, anthropicMask: null, geminiSaved: false, geminiMask: null, preferredFirst: false },
  teacherDailyUsed: 0,
  teacherDailyLimit: 0,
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

  // Public release notes page (accessible without login or API calls)
  if (pathname === '/updates') {
    return <UpdatesPage standalone />;
  }

  // Public student receipt route: `/<6-char-code>`, `/r/<6-char-code>`, or legacy `/r/<32hex>`
  const publicMatch =
    /^\/(?:r\/([a-f0-9]{32}|(?=.*[2-9])[23456789A-HJ-NP-Z]{6})|((?=.*[2-9])[23456789A-HJ-NP-Z]{6}))$/i.exec(
      pathname,
    );
  if (publicMatch) {
    const rawToken = publicMatch[1] || publicMatch[2];
    const normalized = rawToken.length === 6 ? rawToken.toUpperCase() : rawToken.toLowerCase();
    return <PublicReceiptPage token={normalized} />;
  }

  return <TeacherWorkspaceApp />;
}

const NAV_ITEMS: ReadonlyArray<{
  id: NavTab;
  full: string;
  short: string;
  icon: typeof Home;
  masterOnly?: boolean;
}> = [
  { id: 'home', full: '홈', short: '홈', icon: Home },
  { id: 'workspace', full: 'H-STEPS 진단', short: '진단', icon: ClipboardList },
  { id: 'submissions', full: '제출함', short: '제출함', icon: Inbox },
  { id: 'cases', full: '기록 · 검토큐', short: '기록', icon: FolderClock },
  { id: 'curriculum', full: '교육과정 계통도', short: '계통도', icon: Compass },
  { id: 'approvals', full: '회원 승인', short: '승인', icon: UserCheck, masterOnly: true },
  { id: 'updates', full: '업데이트 내역', short: '업데이트', icon: Sparkles },
  { id: 'settings', full: '설정 · AI 키', short: '설정', icon: Settings },
];

function TeacherWorkspaceApp() {
  const [nav, setNav] = useState<NavTab>('home');
  // Master only: number of sign-ups waiting for approval (null = unknown / not master)
  const [pendingMemberCount, setPendingMemberCount] = useState<number | null>(null);
  const [core, setCore] = useState<CurriculumCoreData | null>(null);
  const [aiStatus, setAiStatus] = useState<AiProviderStatus>(DEFAULT_AI_STATUS);
  const [jobOwner, setJobOwner] = useState('');
  const previousOwner = useRef('');
  const [recoveredRevision, setRecoveredRevision] = useState<RecoveredRevision | null>(null);
  const [userEmail, setUserEmail] = useState<string | null>(null);
  const [userDisplayName, setUserDisplayName] = useState<string | null>(null);
  const [localTeachingLink, setLocalTeachingLink] = useState<{ url: string; label: string }>(() =>
    readLocalTeachingLink(),
  );
  const [localRevealDefault, setLocalRevealDefault] = useState<boolean>(() => readLocalRevealDefault());
  const [atiSettings, setAtiSettings] = useState<AtiSettings | null>(null);
  const [submissions, setSubmissions] = useState<SubmissionSummary[]>([]);
  const [liveTarget, setLiveTarget] = useState<{
    receiptId: string;
    summary: SubmissionSummary | null;
    returnTab: NavTab;
  } | null>(null);
  const [caseSolutionsTarget, setCaseSolutionsTarget] = useState<{
    caseId: string | null;
    studentCase: StudentCase | null;
    studentLabel?: string;
    unitLabel?: string;
    title?: string;
    receiptIds?: string[];
    initialReceiptId?: string | null;
    returnTab: NavTab;
  } | null>(null);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [quickPrefBusy, setQuickPrefBusy] = useState(false);
  const accountMenuRef = useRef<HTMLDivElement | null>(null);
  const accountTriggerRef = useRef<HTMLButtonElement | null>(null);
  const accountPopoverRef = useRef<HTMLDivElement | null>(null);
  const authTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [photoRetentionDays, setPhotoRetentionDays] = useState(14);
  const [cropState, setCropState] = useState<{ slot: 'scan' | 'express'; src: string } | null>(null);

  // Modals & UI feedback
  const [unitModalOpen, setUnitModalOpen] = useState(false);
  const [receiptModal, setReceiptModal] = useState<{
    snapshot: ReceiptSnapshot;
    answerKey: ReceiptAnswerKey | null;
  } | null>(null);
  const [personalKeyPrompt, setPersonalKeyPrompt] = useState<{ msg: string; tiers: string[] } | null>(null);
  const [oauthError, setOauthError] = useState<string | null>(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [checkingApproval, setCheckingApproval] = useState(false);
  const [toast, setToast] = useState<{ id: number; msg: string } | null>(null);
  const [aiNotice, setAiNotice] = useState<{ id: number; msg: string } | null>(null);
  const aiNoticeShownRef = useRef<Map<string, number>>(new Map());

  const showToast = useCallback((msg: string) => {
    setToast({ id: Date.now() + Math.random(), msg });
  }, []);

  const {
    cases,
    activeCase,
    activeRef,
    scanPhoto,
    expressPhoto,
    expressPhotoExpiresAt,
    setScanPhoto,
    setExpressPhoto,
    setExpressPhotoExpiresAt,
    reloadCases,
    updateActiveCase,
    updateCaseById,
    setCasePhoto,
    openCase,
    startNewCase,
    deleteCase,
    resetOnSignOut,
    persistImmediate, prepareCaseForAi, runAiCaseChange, receiveAiCase, commitReviewedRevision, casesRef,
  } = useCaseStore(showToast);

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [nav]);

  useEffect(() => {
    if (!toast) return;
    const ms = toast.msg.length > 36 ? 4500 : 2800;
    const t = setTimeout(() => setToast(null), ms);
    return () => clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    if (!aiNotice) return;
    const t = setTimeout(() => setAiNotice(null), 10_000);
    return () => clearTimeout(t);
  }, [aiNotice]);

  // Personal API key fallback / AI runtime notices from src/lib/api.ts (60s dedup per message)
  useEffect(() => {
    const DEDUP_MS = 60_000;
    const onAiNotice = (event: Event) => {
      const detail = (event as CustomEvent<{ kind?: string; message?: string }>).detail;
      const msg =
        typeof detail?.message === 'string' && detail.message.trim()
          ? detail.message.trim()
          : '개인 API 키 오류로 공용 AI를 사용했어요. 설정에서 키를 확인해 주세요.';
      const now = Date.now();
      const prev = aiNoticeShownRef.current.get(msg) ?? 0;
      if (now - prev < DEDUP_MS) return;
      aiNoticeShownRef.current.set(msg, now);
      setAiNotice({ id: now + Math.random(), msg });
    };
    window.addEventListener('baeum:ai-notice', onAiNotice);
    return () => window.removeEventListener('baeum:ai-notice', onAiNotice);
  }, []);

  useEffect(() => {
    return () => {
      if (authTimerRef.current) clearTimeout(authTimerRef.current);
    };
  }, []);

  const refreshStatus = useCallback(async (): Promise<AiProviderStatus | null> => {
    try {
      const st = await fetchAiStatus();
      // Never overwrite a valid status snapshot (e.g. master UI) on a transient 5xx/network blip
      if (st.authState === 'network_error') return st;
      setAiStatus(st);
      setPhotoRetentionDays(st.photoRetentionDays || 14);
      return st;
    } catch {
      // Keep previous status snapshot on transient network errors
      return null;
    }
  }, []);

  const handleCheckApprovalStatus = useCallback(async () => {
    setCheckingApproval(true);
    try {
      const st = await refreshStatus();
      if (!st || st.authState === 'network_error') {
        showToast('네트워크 오류로 승인 상태를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.');
      } else if (st.authState === 'authorized') {
        showToast('승인되었습니다. 이제 모든 AI 기능을 사용할 수 있습니다.');
      } else if (st.accessState === 'rejected') {
        showToast('가입 요청이 거절 또는 보류 상태입니다. 마스터 관리자에게 문의해 주세요.');
      } else if (st.accessState === 'unconfirmed') {
        showToast('이메일 인증이 아직 완료되지 않았습니다. 받은편지함을 확인해 주세요.');
      } else {
        showToast('아직 승인 전입니다. 마스터 승인 후 다시 확인해 주세요.');
      }
    } finally {
      setCheckingApproval(false);
    }
  }, [refreshStatus, showToast]);

  // Master sessions: load how many sign-ups wait for approval (shown in dedicated 회원 승인 tab badge + banner)
  const isAuthorizedTeacher = Boolean(userEmail && aiStatus.authState === 'authorized');
  const masterSignedIn = Boolean(isAuthorizedTeacher && aiStatus.userRole === 'master');

  const refreshSubmissions = useCallback(async () => {
    if (!isAuthorizedTeacher) {
      setSubmissions([]);
      return;
    }
    try {
      const list = await fetchSubmissions();
      setSubmissions(list);
    } catch {
      // Non-critical in background; SubmissionsView renders its own error state
    }
  }, [isAuthorizedTeacher]);

  useEffect(() => {
    void refreshSubmissions();
  }, [refreshSubmissions]);

  const refreshAtiSettings = useCallback(async () => {
    if (!isAuthorizedTeacher) {
      setAtiSettings(null);
      return;
    }
    const next = await fetchAtiSettings();
    setAtiSettings(next);
  }, [isAuthorizedTeacher]);

  useEffect(() => {
    void refreshAtiSettings();
  }, [refreshAtiSettings]);

  useEffect(() => {
    if (nav === 'settings' && isAuthorizedTeacher && atiSettings?.available) {
      void refreshAtiSettings();
    }
  }, [nav, isAuthorizedTeacher, atiSettings?.available, refreshAtiSettings]);

  const openTeacherLive = useCallback(
    (receiptId: string, summary?: SubmissionSummary | null) => {
      setCaseSolutionsTarget(null);
      setLiveTarget({ receiptId, summary: summary ?? null, returnTab: nav });
      setNav('submissions');
      if (!summary) void refreshSubmissions();
    },
    [nav, refreshSubmissions],
  );

  const openCaseSolutions = useCallback(
    (target: {
      caseId?: string | null;
      studentCase?: StudentCase | null;
      studentLabel?: string;
      unitLabel?: string;
      title?: string;
      receiptIds?: string[];
      initialReceiptId?: string | null;
    }) => {
      const resolvedCaseId = target.caseId ?? target.studentCase?.id ?? null;
      const matchedCase =
        target.studentCase ?? (resolvedCaseId ? cases.find((c) => c.id === resolvedCaseId) ?? null : null);
      setLiveTarget(null);
      setCaseSolutionsTarget({
        caseId: resolvedCaseId,
        studentCase: matchedCase,
        studentLabel: target.studentLabel ?? matchedCase?.studentLabel,
        unitLabel: target.unitLabel,
        title: target.title ?? matchedCase?.title,
        receiptIds: target.receiptIds,
        initialReceiptId: target.initialReceiptId ?? null,
        returnTab: nav,
      });
      setNav('cases');
      void refreshSubmissions();
    },
    [cases, nav, refreshSubmissions],
  );
  useEffect(() => {
    if (!masterSignedIn) {
      setPendingMemberCount(null);
      setNav((prev) => (prev === 'approvals' ? 'home' : prev));
      return;
    }
    let cancelled = false;
    fetchMembers()
      .then((r) => {
        if (!cancelled) setPendingMemberCount(r.pendingCount);
      })
      .catch(() => {
        // Non-critical: the Member Approval tab shows its own load error
      });
    return () => {
      cancelled = true;
    };
  }, [masterSignedIn, userEmail]);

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

    const sb = getSupabase();
    if (sb) {
      const applyUserMeta = (user: { id:string; email?: string; user_metadata?: Record<string, unknown> } | null | undefined) => {
        const nextOwner = user?.id ?? '';
        if (nextOwner && previousOwner.current && previousOwner.current !== nextOwner) {
          clearLocalStudentCache();
          resetOnSignOut();
          setRecoveredRevision(null);
          setLiveTarget(null);
          setCaseSolutionsTarget(null);
          setSubmissions([]);
          setAtiSettings(null);
        }
        previousOwner.current = nextOwner;
        configureAiJobClient(nextOwner, prepareCaseForAi, commitReviewedRevision);
        setJobOwner(nextOwner);
        setUserEmail(user?.email || null);
        const meta = user?.user_metadata || {};
        const name =
          (typeof meta.full_name === 'string' && meta.full_name.trim()) ||
          (typeof meta.name === 'string' && meta.name.trim()) ||
          null;
        setUserDisplayName(name);
      };
      let initialHandled = false;
      sb.auth
        .getSession()
        .then(({ data }) => {
          applyUserMeta(data.session?.user);
          if (!initialHandled) {
            initialHandled = true;
            void reloadCases();
            void refreshStatus();
          }
        })
        .catch(() => {
          void reloadCases();
          void refreshStatus();
        });
      const { data: sub } = sb.auth.onAuthStateChange((event, session) => {
        if (event === 'SIGNED_OUT') {
          clearLocalStudentCache();
          resetOnSignOut();
          setRecoveredRevision(null);
          setAtiSettings(null);
          setSubmissions([]);
          setLiveTarget(null);
          setCaseSolutionsTarget(null);
          setAccountMenuOpen(false);
          setAiStatus({ ...DEFAULT_AI_STATUS, authState: 'signed_out' });
          applyUserMeta(null);
          return;
        }
        applyUserMeta(session?.user);
        if (event === 'TOKEN_REFRESHED') {
          // Do not reload cases on token refresh to avoid racing in-flight edits
          return;
        }
        if (event === 'SIGNED_IN') {
          setOauthError(null);
        }
        if (event === 'INITIAL_SESSION' && initialHandled) return;
        initialHandled = true;
        void reloadCases();
        void refreshStatus();
      });
      return () => {
        window.removeEventListener('pageshow', onPageShow);
        sub.subscription.unsubscribe();
      };
    }

    void reloadCases();
    void refreshStatus();
    return () => window.removeEventListener('pageshow', onPageShow);
  }, [refreshStatus, reloadCases, resetOnSignOut, showToast, prepareCaseForAi, commitReviewedRevision]);

  const closeAccountMenu = useCallback((returnFocus = false) => {
    setAccountMenuOpen(false);
    if (returnFocus) {
      requestAnimationFrame(() => accountTriggerRef.current?.focus());
    }
  }, []);

  useEffect(() => {
    if (!accountMenuOpen) return;
    requestAnimationFrame(() => accountPopoverRef.current?.focus());
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeAccountMenu(true);
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (accountMenuRef.current && !accountMenuRef.current.contains(e.target as Node)) {
        closeAccountMenu(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [accountMenuOpen, closeAccountMenu]);

  // A pad whose paper prints the item keeps its tools just under this sticky bar while the page scrolls
  // (SHEET-CONTRACT 1.5): the bar's height, as `--app-topbar-h` on the shell (read in workspace.css).
  const topbarRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const bar = topbarRef.current;
    const shell = bar?.parentElement;
    if (!bar || !shell) return undefined;
    const sync = () => shell.style.setProperty('--app-topbar-h', `${Math.ceil(bar.getBoundingClientRect().height)}px`);
    sync();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(sync);
    observer.observe(bar);
    return () => observer.disconnect();
  }, []);

  const handleQuickGoogleLogin = useCallback(async () => {
    if (!isSupabaseConfigured) {
      setNav('settings');
      showToast('Supabase 설정이 연결되면 Google 로그인이 활성화됩니다.');
      return;
    }
    setAuthBusy(true);
    try {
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
      if (authTimerRef.current) clearTimeout(authTimerRef.current);
      authTimerRef.current = setTimeout(() => setAuthBusy(false), 6000);
    } catch (err) {
      setAuthBusy(false);
      showToast(err instanceof Error ? err.message : 'Google 로그인을 시작하지 못했습니다.');
    }
  }, [showToast]);

  const handleSignOut = useCallback(async () => {
    if (!(await signOutThisDevice())) {
      showToast('로그아웃하지 못했습니다. 이 기기에 로그인이 남아 있으니 잠시 후 다시 눌러 주세요.');
      return;
    }
    clearLocalStudentCache();
    resetOnSignOut();
    setAtiSettings(null);
    setSubmissions([]);
    setLiveTarget(null);
    setCaseSolutionsTarget(null);
    setUserEmail(null);
    setUserDisplayName(null);
    setAccountMenuOpen(false);
    setAiStatus({ ...DEFAULT_AI_STATUS, authState: 'signed_out' });
    showToast('로그아웃하고 이 기기의 임시 학생 캐시를 비웠습니다.');
  }, [resetOnSignOut, showToast]);

  const effectivePreferences: TeacherPreferences = useMemo(() => {
    if (userEmail && aiStatus.authState === 'authorized' && aiStatus.preferences) {
      return aiStatus.preferences;
    }
    return {
      ...DEFAULT_PREFERENCES,
      teachingLinkUrl: localTeachingLink.url,
      teachingLinkLabel: localTeachingLink.label,
      revealAnswersDefault: localRevealDefault,
    };
  }, [userEmail, aiStatus.authState, aiStatus.preferences, localTeachingLink, localRevealDefault]);

  const handleSavePreferences = useCallback(
    async (patch: Partial<TeacherPreferences>) => {
      if (userEmail && aiStatus.authState === 'authorized') {
        setQuickPrefBusy(true);
        try {
          const res = await saveTeacherPreferences(patch);
          setAiStatus((prev) => ({ ...prev, preferences: res.preferences }));
          await refreshStatus();
          showToast('계정 설정을 저장했습니다.');
        } catch (err) {
          showToast(err instanceof Error ? err.message : '계정 설정 저장에 실패했습니다.');
          throw err;
        } finally {
          setQuickPrefBusy(false);
        }
        return;
      }
      if (patch.revealAnswersDefault !== undefined) {
        writeLocalRevealDefault(Boolean(patch.revealAnswersDefault));
        setLocalRevealDefault(Boolean(patch.revealAnswersDefault));
        showToast(
          patch.revealAnswersDefault
            ? '로컬 기본값: 새 영수증에서 학생에게 정답을 바로 공개합니다.'
            : '로컬 기본값: 새 영수증에서 학생에게 정답을 비공개로 둡니다.',
        );
      }
      if (patch.teachingLinkUrl !== undefined || patch.teachingLinkLabel !== undefined) {
        const nextUrl =
          patch.teachingLinkUrl !== undefined
            ? sanitizeTeachingLinkUrl(patch.teachingLinkUrl)
            : localTeachingLink.url;
        if (!nextUrl) {
          showToast('https:// 또는 http://로 시작하는 올바른 주소를 입력해 주세요.');
          return;
        }
        const nextLabel =
          patch.teachingLinkLabel !== undefined
            ? sanitizeTeachingLinkLabel(patch.teachingLinkLabel)
            : localTeachingLink.label;
        writeLocalTeachingLink(nextUrl, nextLabel);
        setLocalTeachingLink({ url: nextUrl, label: nextLabel });
        showToast(`로컬 설정에 T 단계 링크(${nextLabel})를 저장했습니다.`);
      }
    },
    [userEmail, aiStatus.authState, localTeachingLink, refreshStatus, showToast],
  );

  const reviewQueueCount = useMemo(
    () => cases.filter((c) => computeReviewReasons(c).length > 0).length,
    [cases],
  );
  const submissionsAttentionCount = useMemo(
    () =>
      submissions.filter((s) =>
        s.items.some(
          (it) =>
            (it.submitCount > 0 || Boolean(it.submittedAt)) &&
            it.teacherVerdict === null &&
            (it.correct === null || it.correct === false),
        ),
      ).length,
    [submissions],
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

  /** Photos of a slot that the server did not delete and no case holds; 「삭제」 tries them again. */
  const undeletedPhotosRef = useRef(new Map<string, string[]>());
  /** The upload running for a case's photo (`caseId:slot`). `dropped`: the teacher removed or replaced that photo meanwhile. */
  const photoUploadsRef = useRef(new Map<string, { result: Promise<{ id: string; expiresAt: string } | null>; dropped: boolean }>());

  const handleCropConfirm = async (res: CroppedImageResult) => {
    if (!cropState) return;
    const slot = cropState.slot;
    const targetCaseId = activeRef.current.id;
    const uploadKey = `${targetCaseId}:${slot}`;
    const replaced = photoUploadsRef.current.get(uploadKey);
    if (replaced && !replaced.dropped) {
      replaced.dropped = true;
      void replaced.result.then((photo) => (photo ? deleteShortTermPhoto(photo.id) : undefined)).catch(() => {});
    }
    setCropState(null);
    if (slot === 'scan') setScanPhoto(res);
    else setExpressPhoto(res);
    showToast('사진 영역을 적용했습니다.');

    if (jobOwner) {
      try {
        const upload = uploadShortTermPhoto({
          owner: jobOwner,
          caseId: targetCaseId,
          slot,
          base64: res.base64,
          mimeType: res.mimeType,
        });
        trackAiPhotoUpload(res.base64,upload);
        const running = { result: upload, dropped: false };
        photoUploadsRef.current.set(uploadKey, running);
        const uploaded = await upload.finally(() => {
          if (photoUploadsRef.current.get(uploadKey) === running) photoUploadsRef.current.delete(uploadKey);
        });
        if (!uploaded || running.dropped) return;
        if (!(await setCasePhoto(targetCaseId, slot, uploaded.id))) {
          // The case is gone: nobody could see or delete this photo any more.
          await deleteShortTermPhoto(uploaded.id);
        } else if (slot === 'express' && activeRef.current.id === targetCaseId) {
          setExpressPhotoExpiresAt(uploaded.expiresAt);
        }
      } catch {
        // Non-blocking: local RAM preview remains active
      }
    }
  };

  const handleRemovePhoto = async (slot: 'scan' | 'express') => {
    const targetCaseId = activeRef.current.id;
    const clearPreview = () => {
      if (activeRef.current.id !== targetCaseId) return;
      if (slot === 'scan') setScanPhoto(null);
      else {
        setExpressPhoto(null);
        setExpressPhotoExpiresAt(null);
      }
    };
    const attached = activeRef.current[slot].photoId ?? null;
    const photoKey = `${targetCaseId}:${slot}`;
    // Still being uploaded: it has no number yet, so it is deleted as soon as it has one.
    const running = photoUploadsRef.current.get(photoKey);
    let uploading: string | null = null;
    if (running) {
      running.dropped = true;
      clearPreview();
      showToast('올리던 사진을 지우고 있습니다.');
      uploading = (await running.result.catch(() => null))?.id ?? null;
    }
    const failed: string[] = [];
    for (const id of new Set([attached, uploading, ...(undeletedPhotosRef.current.get(photoKey) ?? [])])) {
      if (!id) continue;
      try {
        await deleteShortTermPhoto(id);
      } catch {
        failed.push(id);
      }
    }
    // A case holds one photo per slot. The one it had stays with it, so it can still be seen and deleted; any other is
    // deleted along with it the next time.
    const [keep, ...others] = failed;
    undeletedPhotosRef.current.set(photoKey, others);
    if (keep) {
      if (keep !== attached) await setCasePhoto(targetCaseId, slot, keep);
      showToast('사진을 서버에서 지우지 못했습니다. 잠시 후 다시 삭제해 주세요.');
      return;
    }
    if (attached) await setCasePhoto(targetCaseId, slot, null, attached);
    if (!running) clearPreview(); // with one it is cleared already, and may show the next photo by now
    showToast('사진을 삭제했습니다.');
  };

  const handleStartFromHomeFile = async (file: File) => {
    const blank = createBlankCase(activeCase.unitId);
    blank.currentStage = 'express';
    startNewCase(blank);
    setNav('workspace');
    await handlePickPhoto('express', file);
  };

  const handleStartFullSample = () => {
    // Reuse an existing sample case instead of creating duplicate DB records on repeated clicks
    const existingSample = cases.find((c) => c.title === '중1 정수와 유리수 진단 예시' && c.studentLabel === '7번');
    if (existingSample) {
      openCase(existingSample, 'scan');
      setNav('workspace');
      showToast('중1 유리수 전체 예시를 열었습니다.');
      return;
    }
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
    startNewCase(sampleCase, { persistNow: true });
    setNav('workspace');
    showToast('중1 유리수 전체 예시를 열었습니다.');
  };

  const handleIssueStageReceipt = (stage: 'scan' | 'express' | 'feedback') => {
    if (!core) return;
    const { unitMap } = getCurriculumIndex(core);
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
        ...(() => {
          // The core problem as S has it: words, and the figure read from the photo or drawn by the teacher.
          const core = resolveCoreProblem(activeCase, 'scan');
          return {
            problemText: core.text || undefined,
            ...(core.figure ? { problemFigure: core.figure } : {}),
            ...(core.figure && core.figurePresentation !== undefined ? { problemFigurePresentation: core.figurePresentation } : {}),
            ...(!core.figure && core.figureText ? { problemFigureText: core.figureText } : {}),
          };
        })(),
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
      setReceiptModal({ snapshot: snap, answerKey: null });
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
      setReceiptModal({ snapshot: snap, answerKey: null });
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
      setReceiptModal({ snapshot: snap, answerKey: null });
    }
  };

  const handleIssueVariantReceipt = (item: ReconstructedItem): boolean => {
    if (!core) return false;
    const { unitMap } = getCurriculumIndex(core);
    const u = activeCase.unitId ? unitMap.get(activeCase.unitId) : null;
    const snap: ReceiptSnapshot = {
      serialNo: nextReceiptSerial('R'),
      stage: 'reflect',
      issuedAt: formatNow(),
      studentLabel: activeCase.studentLabel,
      unitLabel: u ? `${u.gradeLabel} ${u.name}` : '-',
      title: '질문 영수증',
      badgeText: 'S · 메타인지 성찰',
      badgeColor: '#1d56b8',
      // The student-safe part of the item; 배점 only when the item has one (src/lib/variant.ts).
      reconstructedItem: receiptItemFromVariant(item),
      teacherMessage: '혼자 끝까지 풀 수 있다면, 이 개념을 정말 이해한 거예요.',
      totalCount: 1,
      totalLabel: '문항',
    };
    const variantAnswers = [item.answer.canonical, ...(item.answer.acceptable || [])].filter(Boolean);
    const varLeak = assertStudentSafeSnapshot(snap, variantAnswers, item.prompt);
    if (varLeak && !window.confirm(`정답 노출 주의: ${varLeak}\n그래도 학생용 영수증을 열까요?`)) {
      return false;
    }
    setReceiptModal({ snapshot: snap, answerKey: buildReceiptAnswerKey(item) });
    return true;
  };

  const isPhone = useMediaQuery('(max-width: 599px)');
  const inAppBrowser = isEmbeddedInAppBrowser();
  const isUnauthorizedAccount = Boolean(userEmail && aiStatus.authState === 'unauthorized');
  const isMasterSession = Boolean(userEmail && aiStatus.authState === 'authorized' && aiStatus.userRole === 'master');
  const visibleNavItems = useMemo(
    () => NAV_ITEMS.filter((item) => !item.masterOnly || isMasterSession),
    [isMasterSession],
  );
  const showPendingMembers = isMasterSession && (pendingMemberCount ?? 0) > 0 && nav !== 'approvals';
  const accountLabelFull = userDisplayName || (userEmail ? userEmail.split('@')[0] : '');
  const accountLabelShort = accountLabelFull.length > 10 ? `${accountLabelFull.slice(0, 9)}…` : accountLabelFull;
  const personalKeyProviders = [
    aiStatus.tier3PersonalKey.anthropicSaved ? 'Claude' : null,
    aiStatus.tier3PersonalKey.geminiSaved ? 'Gemini' : null,
  ]
    .filter((x): x is string => Boolean(x))
    .join('/');
  const activeModelSummary =
    aiStatus.activeTier === 1
      ? `Claude · ${aiStatus.tier1Claude.model}`
      : aiStatus.activeTier === 2
        ? `Gemini · ${aiStatus.tier2Vertex.model}`
        : aiStatus.activeTier === 3
          ? aiStatus.tier3PersonalKey.preferredFirst && personalKeyProviders
            ? `개인 키(${personalKeyProviders}) 우선 · 실패 시 공용`
            : '개인 API 키 사용 중'
          : '오프라인 · 키 설정 필요';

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

        <nav
          className={`main-nav${
            visibleNavItems.length >= 8
              ? ' has-8-tabs'
              : visibleNavItems.length === 7
                ? ' has-7-tabs'
                : visibleNavItems.length === 6
                  ? ' has-6-tabs'
                  : ''
          }`}
          aria-label="주 메뉴"
        >
          {visibleNavItems.map(({ id, full, short, icon: Icon }) => (
            <button
              key={id}
              type="button"
              data-nav={id}
              className="nav-item"
              aria-current={nav === id ? 'page' : undefined}
              onClick={() => {
                setLiveTarget(null);
                setCaseSolutionsTarget(null);
                setNav(id);
              }}
            >
              <Icon size={20} aria-hidden="true" />
              <span className="nav-label-full">{full}</span>
              <span className="nav-label-short">{short}</span>
              {id === 'submissions' && submissionsAttentionCount > 0 && (
                <span className="nav-badge" aria-label={`확인 필요 제출 ${submissionsAttentionCount}건`}>
                  {submissionsAttentionCount}
                </span>
              )}
              {id === 'cases' && reviewQueueCount > 0 && (
                <span className="nav-badge" aria-label={`검토 필요 ${reviewQueueCount}건`}>
                  {reviewQueueCount}
                </span>
              )}
              {id === 'approvals' && (pendingMemberCount ?? 0) > 0 && (
                <span className="nav-badge is-warn" aria-label={`가입 승인 대기 ${pendingMemberCount}명`}>
                  {pendingMemberCount}
                </span>
              )}
            </button>
          ))}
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
        <header ref={topbarRef} className={accountMenuOpen ? 'topbar is-account-open' : 'topbar'}>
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
            {jobOwner && !isUnauthorizedAccount && <AiJobNotifications key={jobOwner} owner={jobOwner}
              workspaceCaseId={nav === 'workspace' ? activeCase.id : null} cases={cases}
              receive={receiveAiCase} runCaseChange={runAiCaseChange} workspaceStage={activeCase.currentStage}
              findCase={id => activeRef.current.id === id ? activeRef.current : casesRef.current.find(c => c.id === id)}
              open={(record,stage,revision) => {
                setRecoveredRevision(revision ?? null);
                openCase(record,stage);
                setNav('workspace');
              }}/>}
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
            ) : (
              <div className="account-menu-wrap" ref={accountMenuRef}>
                <button
                  ref={accountTriggerRef}
                  type="button"
                  className={`auth-quick-btn ${isUnauthorizedAccount ? 'is-warning' : 'is-authed'}`}
                  aria-expanded={accountMenuOpen}
                  aria-haspopup="dialog"
                  aria-label={`로그인 계정 ${accountLabelFull} 메뉴 열기`}
                  onClick={() => setAccountMenuOpen((v) => !v)}
                >
                  {isUnauthorizedAccount ? (
                    <ShieldAlert size={15} aria-hidden="true" />
                  ) : (
                    <span className={`tier-dot ${aiStatus.activeTier ? `t${aiStatus.activeTier}` : ''}`} aria-hidden="true" />
                  )}
                  <span className="auth-label-full">{accountLabelFull}</span>
                  <span className="auth-label-short">{accountLabelShort}</span>
                  <ChevronDown size={14} aria-hidden="true" />
                </button>

                {accountMenuOpen && (
                  <div
                    ref={accountPopoverRef}
                    tabIndex={-1}
                    className="account-popover"
                    role="dialog"
                    aria-label="계정 및 AI 모델 빠른 전환"
                  >
                    <div className="account-popover-head">
                      <div className="account-popover-head-row">
                        <div className="row" style={{ gap: 6, marginBottom: 2 }}>
                          <UserCheck size={15} color="var(--accent)" aria-hidden="true" />
                          <strong style={{ fontSize: 14 }}>{accountLabelFull}</strong>
                          {isUnauthorizedAccount ? (
                            <Badge label="미승인" variant="warning" />
                          ) : aiStatus.userRole === 'master' ? (
                            <Badge label="마스터" variant="info" />
                          ) : (
                            <Badge label="승인 교사" variant="success" />
                          )}
                        </div>
                        <Button
                          className="account-popover-close-mobile"
                          label="닫기"
                          variant="ghost"
                          size="md"
                          icon={<X size={16} />}
                          onClick={() => closeAccountMenu(true)}
                        />
                      </div>
                      <div className="hint" style={{ wordBreak: 'break-all' }}>{userEmail}</div>
                      <div className="hint" style={{ marginTop: 4 }}>현재 활성: {activeModelSummary}</div>
                    </div>

                    <div className="account-popover-body">
                    {!isUnauthorizedAccount && (() => {
                      const activeClaudeModel = effectivePreferences.preferredClaudeModel || aiStatus.tier1Claude.model;
                      const activeGeminiModel = effectivePreferences.preferredGeminiModel || aiStatus.tier2Vertex.model;
                      return (
                      <div className="account-popover-section">
                        <div className="field-label" style={{ marginBottom: 6 }}>빠른 AI 제공자 전환</div>
                        <SegmentedControl
                          label="빠른 AI 제공자 선택"
                          size="md"
                          isDisabled={quickPrefBusy}
                          value={effectivePreferences.preferredProvider}
                          onChange={(val) => {
                            if (quickPrefBusy) return;
                            const next: PreferredAiProvider =
                              val === 'anthropic' || val === 'gemini' ? val : 'auto';
                            handleSavePreferences({ preferredProvider: next }).catch(() => {});
                          }}
                        >
                          <SegmentedControlItem value="auto" label="자동" />
                          <SegmentedControlItem value="anthropic" label="Claude" />
                          <SegmentedControlItem value="gemini" label="Gemini" />
                        </SegmentedControl>

                        {effectivePreferences.preferredProvider !== 'gemini' && (
                          <div style={{ marginTop: 10 }}>
                            <label htmlFor="quick-claude-model" className="field-label">Claude 모델</label>
                            <select
                              id="quick-claude-model"
                              disabled={quickPrefBusy}
                              value={activeClaudeModel}
                              onChange={(e) =>
                                handleSavePreferences({ preferredClaudeModel: e.target.value }).catch(() => {})
                              }
                            >
                              {CLAUDE_MODEL_PRESETS.map((m) => (
                                <option key={m.id} value={m.id}>{m.label}</option>
                              ))}
                              {activeClaudeModel &&
                                !CLAUDE_MODEL_PRESETS.some((m) => m.id === activeClaudeModel) && (
                                  <option value={activeClaudeModel}>
                                    {activeClaudeModel} (직접 지정)
                                  </option>
                                )}
                            </select>
                          </div>
                        )}

                        {effectivePreferences.preferredProvider !== 'anthropic' && (
                          <div style={{ marginTop: 10 }}>
                            <label htmlFor="quick-gemini-model" className="field-label">Gemini 모델</label>
                            <select
                              id="quick-gemini-model"
                              disabled={quickPrefBusy}
                              value={activeGeminiModel}
                              onChange={(e) =>
                                handleSavePreferences({ preferredGeminiModel: e.target.value }).catch(() => {})
                              }
                            >
                              {GEMINI_MODEL_PRESETS.map((m) => (
                                <option key={m.id} value={m.id}>{m.label}</option>
                              ))}
                              {activeGeminiModel &&
                                !GEMINI_MODEL_PRESETS.some((m) => m.id === activeGeminiModel) && (
                                  <option value={activeGeminiModel}>
                                    {activeGeminiModel} (직접 지정)
                                  </option>
                                )}
                            </select>
                          </div>
                        )}
                      </div>
                      );
                    })()}

                    <div className="account-popover-section">
                      {isMasterSession && (
                        <button
                          type="button"
                          className="account-popover-link"
                          style={{ marginBottom: 6 }}
                          onClick={() => {
                            setAccountMenuOpen(false);
                            setNav('approvals');
                          }}
                        >
                          <UserCheck size={15} aria-hidden="true" />
                          <span>
                            회원 승인 탭{(pendingMemberCount ?? 0) > 0 ? ` (대기 ${pendingMemberCount})` : ''}
                          </span>
                        </button>
                      )}
                      <a
                        className="account-popover-link"
                        href={effectivePreferences.teachingLinkUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={() => setAccountMenuOpen(false)}
                      >
                        <ExternalLink size={15} aria-hidden="true" />
                        <span>T 단계 · {effectivePreferences.teachingLinkLabel} 새 탭 열기</span>
                      </a>
                    </div>
                    </div>

                    <div className="account-popover-foot">
                      <Button
                        label="설정 열기"
                        variant="secondary"
                        size="md"
                        icon={<Settings size={14} />}
                        onClick={() => {
                          setAccountMenuOpen(false);
                          setNav('settings');
                        }}
                      />
                      <Button
                        label="로그아웃"
                        variant="ghost"
                        size="md"
                        icon={<LogOut size={14} />}
                        onClick={handleSignOut}
                      />
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </header>

        <main className="main-content">
          {(oauthError || isUnauthorizedAccount || showPendingMembers || (!userEmail && inAppBrowser)) && (
            <div className="auth-banner-stack">
              {!userEmail && inAppBrowser && (
                <Banner
                  status="warning"
                  title="앱 내장 브라우저에서 열렸습니다"
                  description="카카오톡·네이버 등 앱 내장 브라우저에서는 Google 보안 정책으로 로그인이 차단될 수 있습니다. Safari 또는 Chrome에서 열어 로그인해 주세요."
                />
              )}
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
                  title={accessStateTitle(aiStatus.accessState)}
                  description={`${userEmail} — ${accessStateMessage(aiStatus.accessState)}`}
                  endContent={
                    <div className="auth-banner-actions">
                      {aiStatus.accessState !== 'rejected' && (
                        <Button
                          label="승인 상태 확인"
                          variant="primary"
                          size="md"
                          isLoading={checkingApproval}
                          onClick={() => void handleCheckApprovalStatus()}
                        />
                      )}
                      <Button
                        label="다른 계정으로 로그인"
                        variant={aiStatus.accessState === 'rejected' ? 'primary' : 'secondary'}
                        size="md"
                        isLoading={authBusy}
                        onClick={handleQuickGoogleLogin}
                      />
                      <Button label="로그아웃" variant="secondary" size="md" onClick={handleSignOut} />
                    </div>
                  }
                />
              )}
              {showPendingMembers && (
                <Banner
                  status="info"
                  title={`가입 승인 대기 ${pendingMemberCount}명`}
                  description="새로 가입한 선생님 계정이 마스터 승인을 기다리고 있습니다."
                  endContent={
                    <div className="auth-banner-actions">
                      <Button
                        label="회원 승인 탭 열기"
                        variant="primary"
                        size="md"
                        onClick={() => setNav('approvals')}
                      />
                    </div>
                  }
                />
              )}
            </div>
          )}
          {nav === 'updates' ? (
            <UpdatesPage />
          ) : !core ? (
            <div className="card" style={{ textAlign: 'center', padding: 44 }} role="status">
              초·중·고 교육과정과 검증 세부유형 데이터를 불러오는 중입니다.
            </div>
          ) : (
            <>
              {nav === 'home' && (
                <HomeView
                  core={core}
                  cases={cases}
                  userEmail={userEmail}
                  authBusy={authBusy}
                  onGoogleLogin={handleQuickGoogleLogin}
                  teachingLinkUrl={effectivePreferences.teachingLinkUrl}
                  teachingLinkLabel={effectivePreferences.teachingLinkLabel}
                  onStartFromFile={handleStartFromHomeFile}
                  onStartDirect={() => {
                    startNewCase(createBlankCase(activeCase.unitId));
                    setNav('workspace');
                  }}
                  onStartSample={handleStartFullSample}
                  onOpenCase={(c, stage) => {
                    openCase(c, stage);
                    setNav('workspace');
                  }}
                  onGoCases={() => setNav('cases')}
                  onOpenUpdates={() => setNav('updates')}
                />
              )}

              {nav === 'workspace' && (
                <WorkspaceFlow
                  recoveredRevision={recoveredRevision?.job.caseId === activeCase.id ? recoveredRevision : null}
                  core={core}
                  studentCase={activeCase}
                  scanPhoto={scanPhoto}
                  expressPhoto={expressPhoto}
                  expressPhotoExpiresAt={expressPhotoExpiresAt}
                  teachingLinkUrl={effectivePreferences.teachingLinkUrl}
                  teachingLinkLabel={effectivePreferences.teachingLinkLabel}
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
                    persistImmediate(activeCase);
                    const next = createBlankCase(activeCase.unitId);
                    next.schoolLevel = activeCase.schoolLevel;
                    next.standardIds = activeCase.standardIds;
                    startNewCase(next);
                    showToast('다음 학생 진단을 시작했습니다. 단원은 그대로 유지했습니다.');
                  }}
                  onIssueStageReceipt={handleIssueStageReceipt}
                  onIssueVariantReceipt={handleIssueVariantReceipt}
                  onPersonalKeyRequired={(tiers, msg) => setPersonalKeyPrompt({ tiers, msg })}
                  onToast={showToast}
                />
              )}

              {nav === 'submissions' &&
                (liveTarget ? (
                  <TeacherLiveView
                    receiptId={liveTarget.receiptId}
                    initialSummary={
                      submissions.find((s) => s.receiptId === liveTarget.receiptId) ?? liveTarget.summary
                    }
                    sharedNoteLabel={(() => {
                      const current =
                        submissions.find((s) => s.receiptId === liveTarget.receiptId) ?? liveTarget.summary;
                      return current ? computeSharedNoteLabel(current, submissions) : null;
                    })()}
                    onBack={() => {
                      const back = liveTarget.returnTab;
                      setLiveTarget(null);
                      setNav(back === 'submissions' ? 'submissions' : back);
                      void refreshSubmissions();
                    }}
                    onToast={showToast}
                    onReceiptRevoked={() => {
                      setLiveTarget(null);
                      void refreshSubmissions();
                    }}
                  />
                ) : (
                  <SubmissionsView
                    isAuthorized={isAuthorizedTeacher}
                    onOpenReceipt={(receiptId, summary) => openTeacherLive(receiptId, summary)}
                    onOpenCaseSolutions={(group) =>
                      openCaseSolutions({
                        caseId: group.caseId,
                        studentLabel: group.studentLabel,
                        unitLabel: group.unitLabel,
                        receiptIds: group.receiptIds,
                        initialReceiptId: group.initialReceiptId,
                      })
                    }
                    onSubmissionsLoaded={setSubmissions}
                    onToast={showToast}
                  />
                ))}

              {nav === 'cases' &&
                (caseSolutionsTarget ? (
                  (() => {
                    const liveCase = caseSolutionsTarget.caseId
                      ? cases.find((c) => c.id === caseSolutionsTarget.caseId) ??
                        caseSolutionsTarget.studentCase
                      : caseSolutionsTarget.studentCase;
                    const unitObj = liveCase?.unitId
                      ? core.units.find((u) => u.id === liveCase.unitId)
                      : null;
                    const unitText =
                      (unitObj ? `${unitObj.gradeLabel} ${unitObj.name}` : '') ||
                      caseSolutionsTarget.unitLabel ||
                      '';
                    const targetReceipts = submissions.filter((s) => {
                      if (!s.shareEnabled || !s.memoEnabled) return false;
                      if (caseSolutionsTarget.caseId) return s.caseId === caseSolutionsTarget.caseId;
                      if (caseSolutionsTarget.receiptIds?.length) {
                        return caseSolutionsTarget.receiptIds.includes(s.receiptId);
                      }
                      return false;
                    });
                    return (
                      <CaseSolutionsView
                        studentCase={liveCase}
                        studentLabel={caseSolutionsTarget.studentLabel || liveCase?.studentLabel}
                        unitLabel={unitText}
                        title={caseSolutionsTarget.title || liveCase?.title}
                        receipts={targetReceipts}
                        initialReceiptId={caseSolutionsTarget.initialReceiptId}
                        onBack={() => {
                          const back = caseSolutionsTarget.returnTab;
                          setCaseSolutionsTarget(null);
                          setNav(back === 'cases' ? 'cases' : back);
                          void refreshSubmissions();
                        }}
                        onOpenCaseWorkspace={
                          liveCase
                            ? () => {
                                openCase(liveCase);
                                setCaseSolutionsTarget(null);
                                setNav('workspace');
                              }
                            : undefined
                        }
                        onToast={showToast}
                        onReceiptRevoked={() => void refreshSubmissions()}
                      />
                    );
                  })()
                ) : (
                  <CasesView
                    core={core}
                    cases={cases}
                    submissions={submissions}
                    onOpenCase={(c, stage) => {
                      openCase(c, stage);
                      setNav('workspace');
                    }}
                    onOpenCaseSolutions={(c, initialReceiptId) =>
                      openCaseSolutions({
                        caseId: c.id,
                        studentCase: c,
                        initialReceiptId: initialReceiptId ?? null,
                      })
                    }
                    onOpenLiveSolution={(receiptId, summary) => openTeacherLive(receiptId, summary)}
                    onCreateNewCase={() => {
                      startNewCase(createBlankCase(activeCase.unitId));
                      setNav('workspace');
                    }}
                    onUpdateCaseById={updateCaseById}
                    onDeleteCase={(id) => {
                      void deleteCase(id);
                    }}
                  />
                ))}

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

              {nav === 'approvals' && isMasterSession && (
                <MemberApprovalPanel
                  masterEmail={userEmail}
                  onToast={showToast}
                  onPendingCountChange={setPendingMemberCount}
                />
              )}

              {nav === 'settings' && (
                <SettingsView
                  aiStatus={aiStatus}
                  userEmail={userEmail}
                  preferences={effectivePreferences}
                  photoRetentionDays={photoRetentionDays}
                  pendingMemberCount={pendingMemberCount}
                  onOpenApprovals={() => setNav('approvals')}
                  onChangeRetentionLocal={setPhotoRetentionDays}
                  onSavePreferences={handleSavePreferences}
                  atiSettings={atiSettings}
                  onAtiSettingsChange={setAtiSettings}
                  onRefreshStatus={refreshStatus}
                  onCheckApprovalStatus={handleCheckApprovalStatus}
                  checkingApproval={checkingApproval}
                  onSignOut={handleSignOut}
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
        snapshot={receiptModal?.snapshot ?? null}
        caseId={activeCase.id}
        caseProblemText={
          receiptModal?.snapshot.stage === 'express'
            ? activeCase.express.problem.trim() ||
              activeCase.scan.problem.trim() ||
              activeCase.reflect.originalProblem.trim() ||
              null
            : activeCase.scan.problem.trim() ||
              activeCase.express.problem.trim() ||
              activeCase.reflect.originalProblem.trim() ||
              null
        }
        caseProblem={(() => {
          // The same problem with its figure: attached to an E·F receipt only when the words are the same.
          const first = resolveCoreProblem(activeCase, receiptModal?.snapshot.stage === 'express' ? 'express' : 'scan');
          return first.text ? first : resolveCoreProblem(activeCase, 'reflect');
        })()}
        answerKey={receiptModal?.answerKey ?? null}
        revealAnswersDefault={Boolean(effectivePreferences.revealAnswersDefault)}
        atiSettings={atiSettings}
        onOpenSettings={() => {
          setReceiptModal(null);
          setNav('settings');
        }}
        onOpenLiveSolution={(receiptId) => {
          setReceiptModal(null);
          openTeacherLive(receiptId);
        }}
        onReceiptIssued={() => void refreshSubmissions()}
        onReceiptRevoked={() => void refreshSubmissions()}
        onClose={() => setReceiptModal(null)}
        onToast={showToast}
      />

      {/* Astryx Dialog: Tier 3 개인 API 키 안내 */}
      <Dialog
        isOpen={Boolean(personalKeyPrompt)}
        onOpenChange={(open) => {
          if (!open) setPersonalKeyPrompt(null);
        }}
        variant={isPhone ? 'fullscreen' : 'standard'}
        width={isPhone ? '100%' : 520}
        maxHeight={isPhone ? '100dvh' : '85dvh'}
        padding={0}
        purpose="info"
      >
        <DialogHeader
          title="개인 API 키 연결 필요"
          subtitle="공용 크레딧이 모두 사용되었거나 연결되지 않았습니다."
          onOpenChange={(open) => {
            if (!open) setPersonalKeyPrompt(null);
          }}
        />
        <div className="dialog-sheet-body">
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
        </div>
        <div className="dialog-sheet-foot">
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
      </Dialog>

      <div
        className="ai-notice-region"
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {aiNotice && (
          <div className="ai-notice-banner" key={aiNotice.id}>
            <Banner
              status="warning"
              elevation="high"
              title="개인 API 키 알림"
              description={aiNotice.msg}
              endContent={
                <div className="ai-notice-actions">
                  <Button
                    label="설정에서 키 확인"
                    variant="primary"
                    size="sm"
                    icon={<KeyRound size={14} />}
                    onClick={() => {
                      setAiNotice(null);
                      setNav('settings');
                    }}
                  />
                  <Button
                    label="닫기"
                    variant="secondary"
                    size="sm"
                    onClick={() => setAiNotice(null)}
                  />
                </div>
              }
            />
          </div>
        )}
      </div>

      <div role="status" aria-live="polite" aria-atomic="true">
        {toast && <div className="toast">{toast.msg}</div>}
      </div>
    </>
  );
}
