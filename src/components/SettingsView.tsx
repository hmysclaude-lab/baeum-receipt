import { useEffect, useRef, useState } from 'react';
import { ExternalLink, FileCheck2, KeyRound, Link2, LogIn, LogOut, RefreshCw, ShieldCheck, SlidersHorizontal, Trash2, UserCheck } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Switch } from '@astryxdesign/core/Switch';
import type { AiProviderStatus, PreferredAiProvider, TeacherPreferences } from '../types/domain.ts';
import { deletePersonalApiKey, savePersonalApiKey, savePhotoRetentionDays } from '../lib/api.ts';
import {
  CLAUDE_MODEL_PRESETS,
  DEFAULT_TEACHING_LINK_LABEL,
  DEFAULT_TEACHING_LINK_URL,
  GEMINI_MODEL_PRESETS,
  sanitizeTeachingLinkLabel,
  sanitizeTeachingLinkUrl,
} from '../lib/modelCatalog.ts';
import {
  PERSONAL_CLAUDE_MODELS,
  PERSONAL_GEMINI_DEFAULT_MODEL,
  PERSONAL_GEMINI_MODELS,
} from '../lib/personalKeyModels.ts';
import { getSupabase, isEmbeddedInAppBrowser, isSupabaseConfigured, startGoogleSignIn } from '../lib/supabase.ts';
import { accessStateMessage } from '../lib/access.ts';
import type { AtiSettings } from '../lib/atiApi.ts';
import { AtiSettingsCard } from './AtiSettingsCard.tsx';

export function SettingsView({
  aiStatus,
  userEmail,
  preferences,
  photoRetentionDays,
  pendingMemberCount,
  onOpenApprovals,
  onChangeRetentionLocal,
  onSavePreferences,
  atiSettings = null,
  onAtiSettingsChange,
  onRefreshStatus,
  onCheckApprovalStatus,
  checkingApproval = false,
  onSignOut,
  onToast,
}: {
  aiStatus: AiProviderStatus;
  userEmail: string | null;
  preferences: TeacherPreferences;
  photoRetentionDays: number;
  pendingMemberCount?: number | null;
  onOpenApprovals?: () => void;
  onChangeRetentionLocal: (days: number) => void;
  onSavePreferences: (patch: Partial<TeacherPreferences>) => Promise<void>;
  atiSettings?: AtiSettings | null;
  onAtiSettingsChange?: (next: AtiSettings) => void;
  onRefreshStatus: () => void | Promise<unknown>;
  onCheckApprovalStatus?: () => void | Promise<void>;
  checkingApproval?: boolean;
  onSignOut: () => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const [provider, setProvider] = useState<'anthropic' | 'gemini'>('anthropic');
  const [apiKey, setApiKey] = useState('');
  const [modelChoice, setModelChoice] = useState<string>('');
  const [customModelInput, setCustomModelInput] = useState('');
  const [savedLocalModels, setSavedLocalModels] = useState<{ anthropic?: string | null; gemini?: string | null }>({});
  const [keyBusy, setKeyBusy] = useState(false);
  const [personalKeyFirstBusy, setPersonalKeyFirstBusy] = useState(false);
  const [optimisticKeyFirst, setOptimisticKeyFirst] = useState<boolean | null>(null);
  const [magicBusy, setMagicBusy] = useState(false);
  const [prefBusy, setPrefBusy] = useState(false);
  const [linkBusy, setLinkBusy] = useState(false);
  const [revealBusy, setRevealBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [emailInput, setEmailInput] = useState('');
  const [oauthBusy, setOauthBusy] = useState(false);
  const oauthTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Per-account AI provider & model preference form state + dirty tracking so background status refreshes don't wipe edits
  const [aiPrefsDirty, setAiPrefsDirty] = useState(false);
  const [linkDirty, setLinkDirty] = useState(false);
  const [prefProvider, setPrefProvider] = useState<PreferredAiProvider>(preferences.preferredProvider);
  const [prefClaude, setPrefClaude] = useState<string>(
    preferences.preferredClaudeModel || aiStatus.tier1Claude.model || 'claude-opus-5-5',
  );
  const [prefGemini, setPrefGemini] = useState<string>(
    preferences.preferredGeminiModel || aiStatus.tier2Vertex.model || 'gemini-4-neon',
  );
  const [customClaude, setCustomClaude] = useState<string>('');
  const [customGemini, setCustomGemini] = useState<string>('');
  const [allowFallback, setAllowFallback] = useState<boolean>(preferences.allowFallback);

  // Per-account H-STEPS T (Teaching) stage custom link form state
  const [teachingUrl, setTeachingUrl] = useState<string>(preferences.teachingLinkUrl);
  const [teachingLabel, setTeachingLabel] = useState<string>(preferences.teachingLinkLabel);

  const inAppBrowser = isEmbeddedInAppBrowser();
  const isUnauthorizedAccount = Boolean(userEmail && aiStatus.authState === 'unauthorized');
  const isApprovedAccount = Boolean(userEmail && aiStatus.authState === 'authorized');
  const isMaster = aiStatus.userRole === 'master';
  const personalKeyInfo = aiStatus.tier3PersonalKey as AiProviderStatus['tier3PersonalKey'] & {
    anthropicModel?: string | null;
    geminiModel?: string | null;
  };
  const hasAnyPersonalKey = Boolean(personalKeyInfo.anthropicSaved || personalKeyInfo.geminiSaved);
  const savedPersonalProviderNames = [
    personalKeyInfo.anthropicSaved ? 'Claude' : null,
    personalKeyInfo.geminiSaved ? 'Gemini' : null,
  ].filter((x): x is string => Boolean(x));
  const savedPersonalKeyFirst = Boolean(
    preferences.personalKeyFirst ?? personalKeyInfo.preferredFirst,
  );
  const isPersonalKeyFirstSwitchOn =
    hasAnyPersonalKey && (optimisticKeyFirst ?? savedPersonalKeyFirst);
  const isPersonalKeyFirstActive = Boolean(
    hasAnyPersonalKey && (personalKeyInfo.preferredFirst ?? preferences.personalKeyFirst),
  );
  const defaultAccountClaudeModel =
    preferences.preferredClaudeModel || aiStatus.tier1Claude.model || 'claude-opus-5-5';
  const personalModelPresets = provider === 'anthropic' ? PERSONAL_CLAUDE_MODELS : PERSONAL_GEMINI_MODELS;
  const tier1Limit = aiStatus.tier1Claude.dailyLimit ?? 1000;
  const tier2Limit = aiStatus.tier2Vertex.dailyLimit ?? 1000;
  const poolLimitSummary =
    tier1Limit === tier2Limit
      ? tier1Limit > 0
        ? `Claude·Vertex 각 일 ${tier1Limit.toLocaleString()}회`
        : 'Claude·Vertex 무제한'
      : `Claude 일 ${tier1Limit > 0 ? `${tier1Limit.toLocaleString()}회` : '무제한'} · Vertex 일 ${tier2Limit > 0 ? `${tier2Limit.toLocaleString()}회` : '무제한'}`;

  useEffect(() => {
    setOptimisticKeyFirst(null);
  }, [savedPersonalKeyFirst, hasAnyPersonalKey]);

  useEffect(() => {
    return () => {
      if (oauthTimerRef.current) clearTimeout(oauthTimerRef.current);
    };
  }, []);

  // Sync AI preferences from server only when user is not mid-edit
  useEffect(() => {
    if (aiPrefsDirty) return;
    setPrefProvider(preferences.preferredProvider);
    const cModel = preferences.preferredClaudeModel || aiStatus.tier1Claude.model || 'claude-opus-5-5';
    const gModel = preferences.preferredGeminiModel || aiStatus.tier2Vertex.model || 'gemini-4-neon';
    if (CLAUDE_MODEL_PRESETS.some((m) => m.id === cModel)) {
      setPrefClaude(cModel);
      setCustomClaude('');
    } else if (isMaster) {
      setPrefClaude('__custom__');
      setCustomClaude(cModel);
    } else {
      setPrefClaude(CLAUDE_MODEL_PRESETS[0].id);
      setCustomClaude('');
    }
    if (GEMINI_MODEL_PRESETS.some((m) => m.id === gModel)) {
      setPrefGemini(gModel);
      setCustomGemini('');
    } else if (isMaster) {
      setPrefGemini('__custom__');
      setCustomGemini(gModel);
    } else {
      setPrefGemini(GEMINI_MODEL_PRESETS[0].id);
      setCustomGemini('');
    }
    setAllowFallback(preferences.allowFallback);
  }, [
    aiPrefsDirty,
    isMaster,
    preferences.preferredProvider,
    preferences.preferredClaudeModel,
    preferences.preferredGeminiModel,
    preferences.allowFallback,
    aiStatus.tier1Claude.model,
    aiStatus.tier2Vertex.model,
  ]);

  useEffect(() => {
    if (linkDirty) return;
    setTeachingUrl(preferences.teachingLinkUrl);
    setTeachingLabel(preferences.teachingLinkLabel);
  }, [linkDirty, preferences.teachingLinkUrl, preferences.teachingLinkLabel]);

  const handleSaveAiPrefs = async () => {
    const resolvedClaude = prefClaude === '__custom__' ? customClaude.trim() : prefClaude;
    const resolvedGemini = prefGemini === '__custom__' ? customGemini.trim() : prefGemini;
    if (prefClaude === '__custom__' && !resolvedClaude) {
      onToast('직접 입력할 Claude 모델 ID를 적어 주세요.');
      return;
    }
    if (prefGemini === '__custom__' && !resolvedGemini) {
      onToast('직접 입력할 Gemini 모델 ID를 적어 주세요.');
      return;
    }
    setPrefBusy(true);
    try {
      await onSavePreferences({
        preferredProvider: prefProvider,
        preferredClaudeModel: resolvedClaude || null,
        preferredGeminiModel: resolvedGemini || null,
        allowFallback,
      });
      setAiPrefsDirty(false);
    } finally {
      setPrefBusy(false);
    }
  };

  const handleSaveTeachingLink = async () => {
    const valid = sanitizeTeachingLinkUrl(teachingUrl);
    if (!valid) {
      onToast('T 단계 링크는 https://로 시작하는 올바른 주소여야 하며 계정 정보(@)를 포함할 수 없습니다.');
      return;
    }
    const cleanLabel = sanitizeTeachingLinkLabel(teachingLabel);
    setLinkBusy(true);
    try {
      await onSavePreferences({
        teachingLinkUrl: valid,
        teachingLinkLabel: cleanLabel,
      });
      setTeachingUrl(valid);
      setTeachingLabel(cleanLabel);
      setLinkDirty(false);
    } finally {
      setLinkBusy(false);
    }
  };

  const handleResetTeachingLink = async () => {
    setTeachingUrl(DEFAULT_TEACHING_LINK_URL);
    setTeachingLabel(DEFAULT_TEACHING_LINK_LABEL);
    setLinkBusy(true);
    try {
      await onSavePreferences({
        teachingLinkUrl: DEFAULT_TEACHING_LINK_URL,
        teachingLinkLabel: DEFAULT_TEACHING_LINK_LABEL,
      });
      setLinkDirty(false);
    } finally {
      setLinkBusy(false);
    }
  };

  const handleToggleRevealDefault = async (checked: boolean) => {
    setRevealBusy(true);
    try {
      await onSavePreferences({ revealAnswersDefault: checked });
    } catch {
      // onSavePreferences already reports the error toast
    } finally {
      setRevealBusy(false);
    }
  };

  const handleGoogleLogin = async () => {
    setOauthBusy(true);
    try {
      const res = await startGoogleSignIn();
      if (!res.ok) {
        setOauthBusy(false);
        setStatusMsg({ ok: false, text: res.message });
        onToast(res.message);
        return;
      }
      if (oauthTimerRef.current) clearTimeout(oauthTimerRef.current);
      oauthTimerRef.current = setTimeout(() => setOauthBusy(false), 6000);
    } catch (err) {
      setOauthBusy(false);
      const msg = err instanceof Error ? err.message : 'Google 로그인을 시작하지 못했습니다.';
      setStatusMsg({ ok: false, text: msg });
      onToast(msg);
    }
  };

  const handleMagicLink = async () => {
    const sb = getSupabase();
    if (!sb || !emailInput.trim()) return;
    setMagicBusy(true);
    try {
      const { error } = await sb.auth.signInWithOtp({
        email: emailInput.trim(),
        options: { emailRedirectTo: window.location.origin },
      });
      if (error) setStatusMsg({ ok: false, text: error.message });
      else setStatusMsg({ ok: true, text: '로그인 링크를 이메일로 보냈습니다. 메일함을 확인해 주세요.' });
    } catch (err) {
      setStatusMsg({ ok: false, text: err instanceof Error ? err.message : '이메일 전송 중 오류가 발생했습니다.' });
    } finally {
      setMagicBusy(false);
    }
  };

  const handleLogout = async () => {
    await onSignOut();
  };

  const handleTogglePersonalKeyFirst = async (checked: boolean) => {
    if (!hasAnyPersonalKey) {
      onToast('먼저 개인 API 키를 등록해 주세요.');
      return;
    }
    setOptimisticKeyFirst(checked);
    setPersonalKeyFirstBusy(true);
    try {
      await onSavePreferences({ personalKeyFirst: checked });
      await onRefreshStatus();
    } catch {
      setOptimisticKeyFirst(null);
    } finally {
      setPersonalKeyFirstBusy(false);
    }
  };

  const handleSaveKey = async () => {
    if (!apiKey.trim()) {
      onToast('API 키를 입력해 주세요.');
      return;
    }
    const resolvedModel = modelChoice === '__custom__' ? customModelInput.trim() : modelChoice;
    if (modelChoice === '__custom__' && !resolvedModel) {
      onToast('직접 입력할 모델명을 적어 주세요.');
      return;
    }
    setKeyBusy(true);
    setStatusMsg(null);
    try {
      const res = await savePersonalApiKey({
        provider,
        apiKey: apiKey.trim(),
        modelOverride: resolvedModel || undefined,
        testBeforeSave: true,
      });
      setApiKey('');
      setSavedLocalModels((prev) => ({ ...prev, [provider]: resolvedModel || null }));
      setStatusMsg({
        ok: true,
        text: `개인 ${provider === 'anthropic' ? 'Claude' : 'Gemini'} 키를 AES-256-GCM으로 암호화 저장했습니다 (${res.keyMask}).`,
      });
      await onRefreshStatus();
    } catch (err) {
      setStatusMsg({ ok: false, text: err instanceof Error ? err.message : '저장 실패' });
    } finally {
      setKeyBusy(false);
    }
  };

  const handleDeleteKey = async (target: 'anthropic' | 'gemini') => {
    if (!window.confirm(`저장된 개인 ${target === 'anthropic' ? 'Claude' : 'Gemini'} 키를 삭제할까요?`)) return;
    const isLastKey =
      (target === 'anthropic' && !personalKeyInfo.geminiSaved) ||
      (target === 'gemini' && !personalKeyInfo.anthropicSaved);
    setKeyBusy(true);
    try {
      await deletePersonalApiKey(target);
      setSavedLocalModels((prev) => ({ ...prev, [target]: null }));
      if (isLastKey) setOptimisticKeyFirst(false);
      setStatusMsg({
        ok: true,
        text: isLastKey
          ? '개인 키를 서버에서 완전히 삭제했습니다. 개인 키 우선 연결도 자동으로 꺼졌습니다.'
          : '개인 키를 서버에서 완전히 삭제했습니다.',
      });
      await onRefreshStatus();
    } catch (err) {
      setStatusMsg({ ok: false, text: err instanceof Error ? err.message : '삭제 실패' });
    } finally {
      setKeyBusy(false);
    }
  };

  const handleRetentionChange = async (days: number) => {
    const prevDays = photoRetentionDays;
    onChangeRetentionLocal(days);
    if (userEmail && isSupabaseConfigured) {
      try {
        await savePhotoRetentionDays(days);
        onToast(`풀이 사진 단기 보관 기간을 ${days}일로 저장했습니다.`);
      } catch (err) {
        onChangeRetentionLocal(prevDays);
        onToast(err instanceof Error ? err.message : '보관 기간 저장 실패');
      }
    } else {
      onToast(`로컬 설정에 사진 보관 기간 ${days}일을 반영했습니다.`);
    }
  };

  return (
    <section aria-labelledby="settings-heading">
      <div className="workspace-heading">
        <h1 id="settings-heading">설정 및 AI 크레딧 연동</h1>
        <p>
          운영자 공용 Claude Opus 5.5, Vertex AI Gemini Neon(XHigh), 교사 개인 키 순으로 자동 전환되며
          모든 API 키는 서버 프록시로만 안전하게 처리됩니다.
        </p>
      </div>

      {/* 1. 3단 AI 폴백 실시간 상태판 */}
      <div className="card">
        <h3><span className="step-num">1</span>3단 AI 자동 폴백 상태</h3>
        {isPersonalKeyFirstActive && (
          <div className="personal-key-status-strip" role="status">
            <KeyRound size={15} aria-hidden="true" />
            <span>
              현재: 개인 키({savedPersonalProviderNames.join('/') || 'Claude/Gemini'}) 우선 · 실패 시 공용
            </span>
          </div>
        )}
        <div className="settings-tier-grid">
          <div className={`settings-tier-card${aiStatus.activeTier === 1 ? ' is-ok' : ''}`}>
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
              <strong>Tier 1 · Claude 공용</strong>
              <Badge
                label={
                  aiStatus.activeTier === 1
                    ? '현재 활성'
                    : aiStatus.tier1Claude.available
                      ? '대기 중'
                      : aiStatus.tier1Claude.configured
                        ? '크레딧 소진'
                        : '미설정'
                }
                variant={aiStatus.activeTier === 1 ? 'success' : aiStatus.tier1Claude.available ? 'info' : 'neutral'}
              />
            </div>
            <div className="hint">모델: {aiStatus.tier1Claude.model}</div>
            <div className="hint">
              상태:{' '}
              {aiStatus.tier1Claude.available
                ? `크레딧 한도 내 무제한 (일 ${tier1Limit > 0 ? `${tier1Limit.toLocaleString()}회` : '무제한'})`
                : '크레딧 소진 또는 미설정'}
            </div>
          </div>

          <div className={`settings-tier-card${aiStatus.activeTier === 2 ? ' is-accent' : ''}`}>
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
              <strong>Tier 2 · Vertex Gemini Neon</strong>
              <Badge
                label={
                  aiStatus.activeTier === 2
                    ? '현재 활성'
                    : aiStatus.tier2Vertex.available
                      ? '대기 중'
                      : aiStatus.tier2Vertex.configured
                        ? '크레딧 소진'
                        : '미설정'
                }
                variant={aiStatus.tier2Vertex.available ? 'info' : 'neutral'}
              />
            </div>
            <div className="hint">
              모델: {aiStatus.tier2Vertex.model} ({aiStatus.tier2Vertex.thinkingLevel})
            </div>
            <div className="hint">
              상태:{' '}
              {aiStatus.tier2Vertex.available
                ? `크레딧 한도 내 무제한 (일 ${tier2Limit > 0 ? `${tier2Limit.toLocaleString()}회` : '무제한'})`
                : '크레딧 소진 또는 미설정'}
            </div>
          </div>

          <div
            className={`settings-tier-card${
              isPersonalKeyFirstActive ? ' is-ok' : aiStatus.activeTier === 3 ? ' is-warn' : ''
            }`}
          >
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
              <strong>Tier 3 · 교사 개인 API 키</strong>
              <Badge
                label={
                  isPersonalKeyFirstActive
                    ? '우선 사용 중'
                    : aiStatus.activeTier === 3
                      ? '현재 활성'
                      : hasAnyPersonalKey
                        ? '대기 중'
                        : '미등록'
                }
                variant={isPersonalKeyFirstActive || hasAnyPersonalKey ? 'success' : 'neutral'}
              />
            </div>
            <div className="hint">Claude: {personalKeyInfo.anthropicMask || '미등록'}</div>
            <div className="hint">Gemini: {personalKeyInfo.geminiMask || '미등록'}</div>
          </div>
        </div>
        <div className="hint" style={{ marginTop: 12 }}>
          오늘 공용 풀 사용량:{' '}
          <strong>
            {aiStatus.teacherDailyLimit > 0
              ? `${aiStatus.teacherDailyUsed} / ${aiStatus.teacherDailyLimit}회`
              : `${aiStatus.teacherDailyUsed}회 · 승인 회원 크레딧 한도 내 무제한 (${poolLimitSummary})`}
          </strong>
          {userEmail && aiStatus.userRole === 'master'
            ? ' · 마스터 승인 계정'
            : userEmail && aiStatus.authState === 'authorized'
              ? ' · 승인 교사 계정'
              : ''}
        </div>
      </div>

      {/* 1-B. 승인 계정 AI 제공자·모델 선택 & T 단계 커스텀 링크 */}
      <div className="grid-2">
        <div className="card">
          <h3>
            <SlidersHorizontal size={18} color="var(--accent)" aria-hidden="true" />
            AI 제공자 및 모델 선택
          </h3>
          {!isApprovedAccount ? (
            <Banner
              status="info"
              title="승인된 교사 계정에서 선택 가능"
              description="승인된 계정으로 로그인하면 공용 Claude와 Vertex Gemini 중 원하는 제공자와 모델을 계정별로 선택해 저장할 수 있습니다."
            />
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div>
                <div className="field-label">우선 사용할 AI 제공자</div>
                <div className="settings-segmented-wrap">
                  <SegmentedControl
                    label="우선 AI 제공자 선택"
                    size="lg"
                    layout="fill"
                    value={prefProvider}
                    onChange={(val) => {
                      setAiPrefsDirty(true);
                      setPrefProvider(val === 'anthropic' || val === 'gemini' ? val : 'auto');
                    }}
                  >
                    <SegmentedControlItem value="auto" label="자동 폴백" />
                    <SegmentedControlItem value="anthropic" label="Claude" />
                    <SegmentedControlItem value="gemini" label="Gemini" />
                  </SegmentedControl>
                </div>
              </div>

              <div className="grid-2" style={{ gap: 10 }}>
                <div>
                  <label htmlFor="pref-claude-model" className="field-label">Claude 모델</label>
                  <select
                    id="pref-claude-model"
                    value={prefClaude}
                    onChange={(e) => {
                      setAiPrefsDirty(true);
                      setPrefClaude(e.target.value);
                    }}
                  >
                    {CLAUDE_MODEL_PRESETS.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label} ({m.note})
                      </option>
                    ))}
                    {isMaster && <option value="__custom__">직접 모델명 입력 (마스터)</option>}
                  </select>
                  {isMaster && prefClaude === '__custom__' && (
                    <input
                      type="text"
                      aria-label="마스터 커스텀 Claude 모델 ID"
                      value={customClaude}
                      onChange={(e) => {
                        setAiPrefsDirty(true);
                        setCustomClaude(e.target.value);
                      }}
                      placeholder="예: claude-opus-5-5"
                      style={{ marginTop: 8 }}
                    />
                  )}
                </div>

                <div>
                  <label htmlFor="pref-gemini-model" className="field-label">Gemini 모델</label>
                  <select
                    id="pref-gemini-model"
                    value={prefGemini}
                    onChange={(e) => {
                      setAiPrefsDirty(true);
                      setPrefGemini(e.target.value);
                    }}
                  >
                    {GEMINI_MODEL_PRESETS.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label} ({m.note})
                      </option>
                    ))}
                    {isMaster && <option value="__custom__">직접 모델명 입력 (마스터)</option>}
                  </select>
                  {isMaster && prefGemini === '__custom__' && (
                    <input
                      type="text"
                      aria-label="마스터 커스텀 Gemini 모델 ID"
                      value={customGemini}
                      onChange={(e) => {
                        setAiPrefsDirty(true);
                        setCustomGemini(e.target.value);
                      }}
                      placeholder="예: gemini-4-neon"
                      style={{ marginTop: 8 }}
                    />
                  )}
                </div>
              </div>

              <label className="checkbox-label-hit">
                <input
                  type="checkbox"
                  checked={allowFallback}
                  onChange={(e) => {
                    setAiPrefsDirty(true);
                    setAllowFallback(e.target.checked);
                  }}
                />
                <span>선택한 제공자가 한도 도달 또는 일시 장애일 때 다른 공용 제공자로 자동 전환</span>
              </label>

              <div className="row settings-save-row" style={{ justifyContent: 'flex-end' }}>
                <Button
                  label="AI 제공자·모델 저장"
                  variant="primary"
                  size="lg"
                  isLoading={prefBusy}
                  onClick={handleSaveAiPrefs}
                />
              </div>
            </div>
          )}
        </div>

        <div className="card">
          <h3>
            <Link2 size={18} color="var(--accent)" aria-hidden="true" />
            H-STEPS T(수업) 단계 연동 링크
          </h3>
          <p className="hint" style={{ marginTop: 0 }}>
            H-STEPS의 <strong>T(Teaching · 수업 실행)</strong> 버튼을 누르면 즉시 새 탭으로 열리는 수업 도구 주소를
            계정마다 자유롭게 설정할 수 있습니다. (기본값: ATIMATH)
          </p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div>
              <label htmlFor="pref-teaching-label" className="field-label">표시 이름</label>
              <input
                id="pref-teaching-label"
                type="text"
                value={teachingLabel}
                onChange={(e) => {
                  setLinkDirty(true);
                  setTeachingLabel(e.target.value);
                }}
                placeholder="예: ATIMATH, 알지오매스, 클래스룸"
                maxLength={32}
              />
            </div>
            <div>
              <label htmlFor="pref-teaching-url" className="field-label">이동 주소 (https://)</label>
              <input
                id="pref-teaching-url"
                type="url"
                value={teachingUrl}
                onChange={(e) => {
                  setLinkDirty(true);
                  setTeachingUrl(e.target.value);
                }}
                placeholder="https://atimath.app"
              />
            </div>
            <div className="settings-form-actions">
              <div className="settings-form-actions-group">
                <Button
                  label="T 링크 저장"
                  variant="primary"
                  size="lg"
                  isLoading={linkBusy}
                  onClick={handleSaveTeachingLink}
                />
                <Button
                  label="ATIMATH 기본값"
                  variant="secondary"
                  size="lg"
                  isDisabled={linkBusy}
                  onClick={handleResetTeachingLink}
                />
              </div>
              {sanitizeTeachingLinkUrl(teachingUrl) && (
                <a
                  href={sanitizeTeachingLinkUrl(teachingUrl)!}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="chip-toggle"
                  style={{ textDecoration: 'none' }}
                >
                  <ExternalLink size={14} aria-hidden="true" />
                  <span>새 탭 열기</span>
                </a>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* 1-B2. 영수증 학생 풀이 기본 설정 */}
      <div className="card">
        <h3>
          <FileCheck2 size={18} color="var(--accent)" aria-hidden="true" />
          학생 풀이 영수증 기본 설정
        </h3>
        <Switch
          label="학생에게 정답 바로 공개(새 영수증 기본값)"
          description="기본은 꺼짐입니다. 켜면 새로 발급하는 영수증에서 학생이 답을 제출한 직후 ○/✕ 결과와 정답을 바로 볼 수 있습니다. 발급할 때 영수증별로 바꾸거나 제출함에서도 언제든 켜고 끌 수 있습니다."
          value={Boolean(preferences.revealAnswersDefault)}
          isLoading={revealBusy}
          isDisabled={isUnauthorizedAccount}
          onChange={(checked) => void handleToggleRevealDefault(checked)}
        />
      </div>

      {/* 1-B3. ATIMATH 탐구 연동 (운영 스위치가 켜져 있을 때만 표시) */}
      {isApprovedAccount && atiSettings?.available && onAtiSettingsChange && (
        <AtiSettingsCard
          settings={atiSettings}
          onChange={onAtiSettingsChange}
          onToast={onToast}
        />
      )}

      {/* 1-C. 마스터 전용: 회원 승인 탭 바로가기 */}
      {userEmail && isApprovedAccount && isMaster && onOpenApprovals && (
        <div className="card">
          <div className="settings-master-row">
            <div className="settings-master-info">
              <h3 style={{ margin: '0 0 6px' }}>
                <UserCheck size={18} color="var(--accent)" aria-hidden="true" />
                마스터 회원 가입 승인 관리
                {(pendingMemberCount ?? 0) > 0 && (
                  <Badge label={`대기 ${pendingMemberCount}`} variant="warning" />
                )}
              </h3>
              <p className="hint" style={{ margin: 0 }}>
                신규 가입 교사 계정의 승인·거절·승인 취소는 좌측(모바일 하단) 전용 「회원 승인」 탭에서 관리할 수 있습니다.
              </p>
            </div>
            <Button
              label="회원 승인 탭 열기"
              variant={(pendingMemberCount ?? 0) > 0 ? 'primary' : 'secondary'}
              size="lg"
              icon={<UserCheck size={16} />}
              onClick={onOpenApprovals}
            />
          </div>
        </div>
      )}

      <div className="grid-2">
        {/* 2. 교사 로그인 (Supabase Auth) */}
        <div className="card">
          <h3><span className="step-num">2</span>교사 계정 (Supabase Auth)</h3>
          {inAppBrowser && (
            <div style={{ marginBottom: 12 }}>
              <Banner
                status="warning"
                title="앱 내장 브라우저 감지"
                description="카카오톡·네이버 등 앱 내장 브라우저에서는 Google 보안 정책으로 로그인이 차단될 수 있습니다. Safari 또는 Chrome에서 열어 로그인해 주세요."
              />
            </div>
          )}
          {userEmail ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className={`settings-account-box${isUnauthorizedAccount ? ' is-warn' : ''}`}>
                <div className="settings-account-info">
                  <div className="row" style={{ gap: 8, marginBottom: 4 }}>
                    <strong className="settings-account-email">{userEmail}</strong>
                    {isUnauthorizedAccount ? (
                      <Badge
                        label={
                          aiStatus.accessState === 'rejected'
                            ? '가입 거절됨'
                            : aiStatus.accessState === 'unconfirmed'
                              ? '이메일 미확인'
                              : '승인 대기'
                        }
                        variant="warning"
                      />
                    ) : aiStatus.userRole === 'master' ? (
                      <Badge label="마스터 승인 계정" variant="info" />
                    ) : (
                      <Badge label="승인된 교사" variant="success" />
                    )}
                  </div>
                  <div className="hint">
                    {isUnauthorizedAccount
                      ? accessStateMessage(aiStatus.accessState)
                      : '사례 기록, 1주 후 재확인, 영수증 QR이 Supabase DB에 동기화됩니다.'}
                  </div>
                </div>
                <div className="settings-account-actions">
                  {isUnauthorizedAccount && aiStatus.accessState !== 'rejected' && (
                    <Button
                      label="승인 상태 확인"
                      variant="secondary"
                      size="lg"
                      icon={<RefreshCw size={15} />}
                      isLoading={checkingApproval}
                      onClick={() => void (onCheckApprovalStatus ? onCheckApprovalStatus() : onRefreshStatus())}
                    />
                  )}
                  <Button
                    label="계정 전환"
                    variant={isUnauthorizedAccount ? 'primary' : 'secondary'}
                    size="lg"
                    icon={<RefreshCw size={15} />}
                    isLoading={oauthBusy}
                    onClick={handleGoogleLogin}
                  />
                  <Button
                    label="로그아웃"
                    variant="secondary"
                    size="lg"
                    icon={<LogOut size={15} />}
                    onClick={handleLogout}
                  />
                </div>
              </div>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {!isSupabaseConfigured && (
                <Banner
                  status="warning"
                  title="로컬 미리보기 모드"
                  description="Supabase URL과 공개 키가 연결되면 Google 로그인과 DB 동기화가 활성화됩니다."
                />
              )}
              <Button
                label="Google 계정으로 교사 로그인"
                variant="primary"
                size="lg"
                width="100%"
                icon={<LogIn size={16} />}
                isLoading={oauthBusy}
                onClick={handleGoogleLogin}
              />
              <p className="hint" style={{ margin: 0 }}>
                PKCE 보안 인증과 계정 선택 화면을 적용해 학교 공용 기기에서도 안전하게 전환할 수 있습니다.
              </p>
              <div>
                <label htmlFor="settings-magic-email" className="field-label">이메일 매직링크 로그인</label>
                <div className="settings-magic-row">
                  <input
                    id="settings-magic-email"
                    type="email"
                    value={emailInput}
                    onChange={(e) => setEmailInput(e.target.value)}
                    placeholder="승인된 교사 이메일 (예: teacher@school.kr)"
                  />
                  <Button
                    label="링크 전송"
                    variant="secondary"
                    size="lg"
                    isLoading={magicBusy}
                    isDisabled={!isSupabaseConfigured}
                    onClick={handleMagicLink}
                  />
                </div>
              </div>
            </div>
          )}
        </div>

        {/* 3. Tier 3 개인 API 키 암호화 등록 */}
        <div className="card">
          <h3><span className="step-num">3</span>개인 API 키 등록 (Tier 3)</h3>
          <p className="hint" style={{ marginTop: 0 }}>
            브라우저에 키를 노출하지 않고 서버에서 AES-256-GCM 암호화 후 프록시로만 호출합니다.
          </p>

          <div className={`personal-key-priority-box${isPersonalKeyFirstSwitchOn ? ' is-active' : ''}`}>
            <Switch
              label="개인 키로 연결(개인 키 우선 사용)"
              description={
                !hasAnyPersonalKey
                  ? '먼저 키를 등록하세요. 등록된 개인 키가 있으면 공용 AI보다 먼저 사용할 수 있습니다.'
                  : isPersonalKeyFirstSwitchOn
                    ? isPersonalKeyFirstActive
                      ? '개인 키로 먼저 호출합니다. 실패하면 공용 AI로 자동 대체됩니다.'
                      : '개인 키 우선이 켜져 있지만, 현재 선택한 AI 제공자에 맞는 개인 키가 없어 공용 AI가 먼저 동작합니다.'
                    : '끄면 공용 Claude·Vertex AI를 먼저 사용하고 개인 키는 비상용으로만 사용합니다.'
              }
              value={isPersonalKeyFirstSwitchOn}
              isLoading={personalKeyFirstBusy}
              isDisabled={!userEmail || isUnauthorizedAccount || !hasAnyPersonalKey || keyBusy}
              onChange={(checked) => void handleTogglePersonalKeyFirst(checked)}
            />
          </div>

          {hasAnyPersonalKey && (
            <div className="personal-key-saved-list" role="list" aria-label="등록된 개인 API 키 목록">
              {personalKeyInfo.anthropicSaved && (
                <div className="personal-key-saved-row" role="listitem">
                  <div className="personal-key-saved-info">
                    <div className="row" style={{ gap: 6 }}>
                      <strong>Claude</strong>
                      <code className="personal-key-mask">{personalKeyInfo.anthropicMask || '등록됨'}</code>
                    </div>
                    <span className="hint">
                      모델:{' '}
                      {personalKeyInfo.anthropicModel ||
                        savedLocalModels.anthropic ||
                        `계정 기본 (${defaultAccountClaudeModel})`}
                    </span>
                  </div>
                  <Button
                    label="삭제"
                    variant="destructive"
                    size="sm"
                    icon={<Trash2 size={14} />}
                    isDisabled={keyBusy}
                    onClick={() => void handleDeleteKey('anthropic')}
                  />
                </div>
              )}
              {personalKeyInfo.geminiSaved && (
                <div className="personal-key-saved-row" role="listitem">
                  <div className="personal-key-saved-info">
                    <div className="row" style={{ gap: 6 }}>
                      <strong>Gemini</strong>
                      <code className="personal-key-mask">{personalKeyInfo.geminiMask || '등록됨'}</code>
                    </div>
                    <span className="hint">
                      모델:{' '}
                      {personalKeyInfo.geminiModel ||
                        savedLocalModels.gemini ||
                        PERSONAL_GEMINI_DEFAULT_MODEL}
                    </span>
                  </div>
                  <Button
                    label="삭제"
                    variant="destructive"
                    size="sm"
                    icon={<Trash2 size={14} />}
                    isDisabled={keyBusy}
                    onClick={() => void handleDeleteKey('gemini')}
                  />
                </div>
              )}
            </div>
          )}

          <div className="settings-segmented-wrap" style={{ marginBottom: 12 }}>
            <SegmentedControl
              label="개인 API 키 제공자"
              size="lg"
              layout="fill"
              value={provider}
              onChange={(val) => {
                const next = val === 'gemini' ? 'gemini' : 'anthropic';
                setProvider(next);
                setModelChoice('');
                setCustomModelInput('');
              }}
            >
              <SegmentedControlItem value="anthropic" label="Anthropic Claude" />
              <SegmentedControlItem value="gemini" label="Google Gemini" />
            </SegmentedControl>
          </div>
          <div style={{ marginBottom: 10 }}>
            <label htmlFor="settings-api-key" className="field-label">API 키</label>
            <input
              id="settings-api-key"
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={provider === 'anthropic' ? 'sk-ant-api03-...' : 'AIza...'}
            />
          </div>
          <div style={{ marginBottom: 12 }}>
            <label htmlFor="settings-model-override" className="field-label">선호 모델 (선택)</label>
            <select
              id="settings-model-override"
              value={modelChoice}
              onChange={(e) => setModelChoice(e.target.value)}
            >
              <option value="">
                {provider === 'anthropic'
                  ? `기본값 사용 (계정 Claude 모델: ${defaultAccountClaudeModel})`
                  : `기본값 사용 (${PERSONAL_GEMINI_DEFAULT_MODEL})`}
              </option>
              {personalModelPresets.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label} ({m.note})
                </option>
              ))}
              <option value="__custom__">직접 입력</option>
            </select>
            {modelChoice === '__custom__' && (
              <input
                id="settings-model-override-custom"
                type="text"
                aria-label="개인 API 키 모델명 직접 입력"
                value={customModelInput}
                onChange={(e) => setCustomModelInput(e.target.value)}
                placeholder={provider === 'anthropic' ? '예: claude-opus-5-5' : '예: gemini-4-neon'}
                style={{ marginTop: 8 }}
              />
            )}
          </div>
          <div className="row settings-save-row" style={{ gap: 8 }}>
            <Button
              label="연결 확인 후 암호화 저장"
              variant="primary"
              size="lg"
              icon={<KeyRound size={15} />}
              isLoading={keyBusy}
              isDisabled={!userEmail || isUnauthorizedAccount}
              onClick={() => void handleSaveKey()}
            />
          </div>
          {(!userEmail || isUnauthorizedAccount) && (
            <p className="hint" style={{ marginTop: 8 }}>
              {isUnauthorizedAccount
                ? '승인된 교사 계정으로 전환한 뒤 개인 키를 저장할 수 있습니다.'
                : '개인 키 저장은 교사 로그인 후 사용할 수 있습니다.'}
            </p>
          )}
          {statusMsg && (
            <div style={{ marginTop: 12 }}>
              <Banner
                status={statusMsg.ok ? 'success' : 'error'}
                title={statusMsg.ok ? '처리 완료' : '오류'}
                description={statusMsg.text}
              />
            </div>
          )}
        </div>
      </div>

      {/* 4. 학생 개인정보 & 사진 단기 보관 정책 (7~30일) */}
      <div className="card">
        <h3><ShieldCheck size={18} color="var(--accent)" aria-hidden="true" /> 학생 개인정보 보호 및 사진 단기 보관</h3>
        <div className="grid-2">
          <div>
            <div className="field-label">학생 풀이 사진 자동 삭제 주기 (비공개 Storage)</div>
            <div className="settings-segmented-wrap">
              <SegmentedControl
                label="사진 보관 기간 선택"
                size="lg"
                layout="fill"
                value={String(photoRetentionDays)}
                onChange={(val) => handleRetentionChange(Number(val))}
              >
                <SegmentedControlItem value="7" label="7일" />
                <SegmentedControlItem value="14" label="14일" />
                <SegmentedControlItem value="21" label="21일" />
                <SegmentedControlItem value="30" label="30일" />
              </SegmentedControl>
            </div>
            <p className="hint" style={{ marginTop: 10 }}>
              Cloudflare Cron이 매일 만료된 사진을 자동 삭제합니다. Express 화면에서 즉시 삭제도 가능합니다.
            </p>
          </div>
          <ul className="hint" style={{ margin: 0, paddingLeft: 18 }}>
            <li><strong>실명 금지 원칙</strong>: 상단 학생 칸에는 번호나 별칭만 기록하며 AI 프롬프트에 전송하지 않습니다.</li>
            <li><strong>교사 계정 격리(RLS)</strong>: 모든 사례, 재확인, 사진은 로그인한 교사 본인 계정으로만 조회·수정됩니다.</li>
            <li><strong>공유 영수증 안전 분리</strong>: 학생에게 전달되는 `/r/:token` 영수증에는 교사용 정답과 내부 메모를 포함하지 않습니다.</li>
            <li>
              <a href="/privacy" style={{ color: 'var(--accent)', fontWeight: 650 }}>
                개인정보 처리방침 전문 보기
              </a>
            </li>
          </ul>
        </div>
      </div>
    </section>
  );
}
