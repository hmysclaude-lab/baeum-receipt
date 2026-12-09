import { useState } from 'react';
import { KeyRound, LogIn, LogOut, ShieldCheck, Trash2 } from 'lucide-react';
import type { AiProviderStatus } from '../types/domain.ts';
import { clearLocalStudentCache, deletePersonalApiKey, savePersonalApiKey, savePhotoRetentionDays } from '../lib/api.ts';
import { getSupabase, isSupabaseConfigured } from '../lib/supabase.ts';

export function SettingsView({
  aiStatus,
  userEmail,
  photoRetentionDays,
  onChangeRetentionLocal,
  onRefreshStatus,
  onToast,
}: {
  aiStatus: AiProviderStatus;
  userEmail: string | null;
  photoRetentionDays: number;
  onChangeRetentionLocal: (days: number) => void;
  onRefreshStatus: () => void;
  onToast: (msg: string) => void;
}) {
  const [provider, setProvider] = useState<'anthropic' | 'gemini'>('anthropic');
  const [apiKey, setApiKey] = useState('');
  const [modelOverride, setModelOverride] = useState('');
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [emailInput, setEmailInput] = useState('');

  const handleGoogleLogin = async () => {
    const sb = getSupabase();
    if (!sb) {
      onToast('Supabase 환경변수(.env)가 설정되면 Google 로그인이 활성화됩니다.');
      return;
    }
    const { error } = await sb.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: window.location.origin },
    });
    if (error) onToast(error.message);
  };

  const handleMagicLink = async () => {
    const sb = getSupabase();
    if (!sb || !emailInput.trim()) return;
    setBusy(true);
    const { error } = await sb.auth.signInWithOtp({
      email: emailInput.trim(),
      options: { emailRedirectTo: window.location.origin },
    });
    setBusy(false);
    if (error) setStatusMsg({ ok: false, text: error.message });
    else setStatusMsg({ ok: true, text: '로그인 링크를 이메일로 보냈습니다. 메일함을 확인해 주세요.' });
  };

  const handleLogout = async () => {
    const sb = getSupabase();
    if (sb) await sb.auth.signOut();
    clearLocalStudentCache();
    onToast('로그아웃하고 공용 기기의 임시 학생 캐시를 비웠습니다.');
    onRefreshStatus();
  };

  const handleSaveKey = async () => {
    if (!apiKey.trim()) {
      onToast('API 키를 입력해 주세요.');
      return;
    }
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await savePersonalApiKey({
        provider,
        apiKey: apiKey.trim(),
        modelOverride: modelOverride.trim() || undefined,
        testBeforeSave: true,
      });
      setApiKey('');
      setStatusMsg({ ok: true, text: `개인 ${provider === 'anthropic' ? 'Claude' : 'Gemini'} 키를 AES-256-GCM으로 암호화 저장했습니다 (${res.keyMask}).` });
      onRefreshStatus();
    } catch (err) {
      setStatusMsg({ ok: false, text: err instanceof Error ? err.message : '저장 실패' });
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteKey = async (target: 'anthropic' | 'gemini') => {
    if (!window.confirm(`저장된 개인 ${target === 'anthropic' ? 'Claude' : 'Gemini'} 키를 삭제할까요?`)) return;
    setBusy(true);
    try {
      await deletePersonalApiKey(target);
      setStatusMsg({ ok: true, text: '개인 키를 서버에서 완전히 삭제했습니다.' });
      onRefreshStatus();
    } catch (err) {
      setStatusMsg({ ok: false, text: err instanceof Error ? err.message : '삭제 실패' });
    } finally {
      setBusy(false);
    }
  };

  const handleRetentionChange = async (days: number) => {
    onChangeRetentionLocal(days);
    if (userEmail && isSupabaseConfigured) {
      try {
        await savePhotoRetentionDays(days);
        onToast(`풀이 사진 단기 보관 기간을 ${days}일로 저장했어요.`);
      } catch (err) {
        onToast(err instanceof Error ? err.message : '보관 기간 저장 실패');
      }
    } else {
      onToast(`로컬 설정에 사진 보관 기간 ${days}일을 반영했어요.`);
    }
  };

  return (
    <div>
      <div className="workspace-heading">
        <span className="workspace-eyebrow">3단 AI 폴백 · 계정 · 개인정보 보호</span>
        <h1>설정 및 AI 크레딧 연동</h1>
        <p>운영자 공용 Claude 크레딧 → Vertex AI (Gemini Neon XHigh) → 교사 개인 키 순으로 자동 전환되며, 모든 API 키는 서버 프록시로만 안전하게 처리됩니다.</p>
      </div>

      {/* 3단 AI 폴백 실시간 상태판 */}
      <div className="card">
        <h3><span className="step-num">1</span>3단 AI 자동 폴백 상태</h3>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: 12 }}>
          <div style={{ padding: 16, borderRadius: 16, border: `1.5px solid ${aiStatus.activeTier === 1 ? 'var(--ok)' : 'var(--line)'}`, background: aiStatus.activeTier === 1 ? '#f2fbf5' : '#fafbfc' }}>
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
              <strong>Tier 1 · Claude 공용</strong>
              <span className={`pill ${aiStatus.tier1Claude.available ? 'ok' : 'muted'}`}>
                {aiStatus.activeTier === 1 ? '현재 활성' : aiStatus.tier1Claude.configured ? '한도/소진' : '미설정'}
              </span>
            </div>
            <div className="hint">모델: {aiStatus.tier1Claude.model}</div>
            <div className="hint">상태: {aiStatus.tier1Claude.available ? '자동 우선 사용 가능' : '대기 또는 미설정'}</div>
          </div>

          <div style={{ padding: 16, borderRadius: 16, border: `1.5px solid ${aiStatus.activeTier === 2 ? 'var(--accent)' : 'var(--line)'}`, background: aiStatus.activeTier === 2 ? '#f0f6ff' : '#fafbfc' }}>
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
              <strong>Tier 2 · Vertex Gemini Neon</strong>
              <span className={`pill ${aiStatus.tier2Vertex.available ? '' : 'muted'}`}>
                {aiStatus.activeTier === 2 ? '현재 활성' : aiStatus.tier2Vertex.configured ? '대기/소진' : '미설정'}
              </span>
            </div>
            <div className="hint">
              모델: {aiStatus.tier2Vertex.model} ({aiStatus.tier2Vertex.thinkingLevel})
            </div>
            <div className="hint">
              자동 전환 풀: {aiStatus.tier2Vertex.available ? '대기 중 (hmysclaude SA)' : '대기 또는 미설정'}
            </div>
          </div>

          <div style={{ padding: 16, borderRadius: 16, border: `1.5px solid ${aiStatus.activeTier === 3 ? '#7e22ce' : 'var(--line)'}`, background: aiStatus.activeTier === 3 ? '#faf5ff' : '#fafbfc' }}>
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
              <strong>Tier 3 · 교사 개인 API 키</strong>
              <span className={`pill ${aiStatus.tier3PersonalKey.anthropicSaved || aiStatus.tier3PersonalKey.geminiSaved ? 'ok' : 'muted'}`}>
                {aiStatus.activeTier === 3 ? '현재 활성' : aiStatus.tier3PersonalKey.anthropicSaved || aiStatus.tier3PersonalKey.geminiSaved ? '대기 중' : '미등록'}
              </span>
            </div>
            <div className="hint">
              Claude: {aiStatus.tier3PersonalKey.anthropicMask || '미등록'}
            </div>
            <div className="hint">
              Gemini: {aiStatus.tier3PersonalKey.geminiMask || '미등록'}
            </div>
          </div>
        </div>
        <div className="hint" style={{ marginTop: 10 }}>
          교사 일일 공용 풀 사용량: <strong>{aiStatus.teacherDailyUsed} / {aiStatus.teacherDailyLimit}</strong>회 · 공용 크레딧 소진 시 자동으로 다음 단계로 전환되며, 모두 소진 시 아래 개인 키 등록을 안내합니다.
        </div>
      </div>

      <div className="grid-2">
        {/* 교사 로그인 (Supabase Auth) */}
        <div className="card">
          <h3><span className="step-num">2</span>교사 계정 (Supabase Auth)</h3>
          {userEmail ? (
            <div className="row" style={{ justifyContent: 'space-between', padding: 14, borderRadius: 14, background: '#f6f8fb' }}>
              <div>
                <strong>{userEmail}</strong>
                <div className="hint">사례 기록 · 1주 후 재확인 · 영수증 QR이 Supabase DB에 동기화됩니다.</div>
              </div>
              <button type="button" className="sm" onClick={handleLogout}>
                <LogOut size={14} /> 로그아웃
              </button>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {!isSupabaseConfigured && (
                <div className="notice warn" style={{ marginBottom: 0 }}>
                  현재 로컬 미리보기 모드입니다. `.env`에 Supabase URL/Key를 연결하면 Google 로그인과 DB 동기화가 활성화됩니다.
                </div>
              )}
              <button type="button" className="primary" onClick={handleGoogleLogin}>
                <LogIn size={15} /> Google 계정으로 교사 로그인
              </button>
              <div className="row" style={{ gap: 8 }}>
                <input
                  type="email"
                  value={emailInput}
                  onChange={(e) => setEmailInput(e.target.value)}
                  placeholder="이메일 매직링크 로그인 (예: teacher@school.kr)"
                  style={{ flex: 1 }}
                />
                <button type="button" onClick={handleMagicLink} disabled={busy || !isSupabaseConfigured}>
                  링크 전송
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Tier 3 개인 API 키 암호화 등록 */}
        <div className="card">
          <h3><span className="step-num">3</span>개인 API 키 등록 (Tier 3 · 크레딧 소진 시)</h3>
          <p className="hint" style={{ marginTop: 0 }}>
            브라우저에 키를 노출하지 않고 서버에서 AES-256-GCM 암호화 후 프록시로만 호출합니다.
          </p>
          <div className="row" style={{ gap: 6, marginBottom: 10 }}>
            <button
              type="button"
              className={provider === 'anthropic' ? 'sm primary' : 'sm'}
              onClick={() => setProvider('anthropic')}
            >
              Anthropic Claude 키
            </button>
            <button
              type="button"
              className={provider === 'gemini' ? 'sm primary' : 'sm'}
              onClick={() => setProvider('gemini')}
            >
              Google Gemini 키
            </button>
          </div>
          <input
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={provider === 'anthropic' ? 'sk-ant-api03-...' : 'AIza...'}
            style={{ marginBottom: 8 }}
          />
          <input
            type="text"
            value={modelOverride}
            onChange={(e) => setModelOverride(e.target.value)}
            placeholder="선호 모델명 (선택 · 비워 두면 기본값 사용)"
            style={{ marginBottom: 10 }}
          />
          <div className="row" style={{ gap: 8 }}>
            <button type="button" className="primary" onClick={handleSaveKey} disabled={busy || !userEmail}>
              <KeyRound size={15} /> 연결 확인 후 암호화 저장
            </button>
            {aiStatus.tier3PersonalKey.anthropicSaved && (
              <button type="button" className="sm danger-btn" onClick={() => handleDeleteKey('anthropic')}>
                <Trash2 size={13} /> Claude 키 삭제
              </button>
            )}
            {aiStatus.tier3PersonalKey.geminiSaved && (
              <button type="button" className="sm danger-btn" onClick={() => handleDeleteKey('gemini')}>
                <Trash2 size={13} /> Gemini 키 삭제
              </button>
            )}
          </div>
          {!userEmail && (
            <p className="hint" style={{ marginTop: 8 }}>개인 키 저장은 교사 로그인 후 사용할 수 있어요.</p>
          )}
          {statusMsg && (
            <div className={`notice ${statusMsg.ok ? '' : 'danger'}`} style={{ marginTop: 10, marginBottom: 0 }}>
              {statusMsg.text}
            </div>
          )}
        </div>
      </div>

      {/* 학생 개인정보 & 사진 단기 보관 정책 (7~30일) */}
      <div className="card">
        <h3><ShieldCheck size={18} color="var(--accent)" /> 학생 개인정보 보호 및 풀이 사진 단기 보관</h3>
        <div className="grid-2">
          <div>
            <label style={{ fontSize: 13.5, fontWeight: 750, display: 'block', marginBottom: 6 }}>
              학생 풀이 사진 자동 삭제 주기 (Supabase Storage 비공개 버킷)
            </label>
            <div className="row" style={{ gap: 8 }}>
              {[7, 14, 21, 30].map((d) => (
                <button
                  key={d}
                  type="button"
                  className={photoRetentionDays === d ? 'primary sm' : 'sm'}
                  onClick={() => handleRetentionChange(d)}
                >
                  {d}일 후 자동 삭제
                </button>
              ))}
            </div>
            <p className="hint" style={{ marginTop: 8 }}>
              Cloudflare Cron이 매일 만료된 사진을 Supabase Storage에서 자동 삭제합니다. Express 화면에서 즉시 삭제도 가능합니다.
            </p>
          </div>
          <ul className="hint" style={{ margin: 0, paddingLeft: 18 }}>
            <li><strong>실명 금지 원칙</strong>: 상단 '학생' 칸에는 번호나 별칭만 기록하며, 학생 라벨은 AI 프롬프트에 전송하지 않습니다.</li>
            <li><strong>교사 전용 격리(RLS)</strong>: 모든 사례·재확인·사진은 로그인한 교사 본인 계정으로만 조회·수정됩니다.</li>
            <li><strong>공유 영수증 안전 분리</strong>: 학생에게 전달되는 `/r/:token` 영수증에는 교사용 정답·내부 관찰 메모를 절대 포함하지 않습니다.</li>
          </ul>
        </div>
      </div>
    </div>
  );
}
