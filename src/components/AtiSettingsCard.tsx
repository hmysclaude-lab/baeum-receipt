import { useEffect, useState } from 'react';
import { CheckCircle2, KeyRound, RefreshCw, Trash2, Unlink } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Switch } from '@astryxdesign/core/Switch';
import {
  AtiApiError,
  checkAtiLink,
  saveAtiSettings,
  type AtiCheck,
  type AtiConsent,
  type AtiSettings,
  type AtiSettingsPatch,
} from '../lib/atiApi.ts';
import { AtiMark } from './AtiButton.tsx';

export interface AtiSettingsCardProps {
  settings: AtiSettings;
  onChange: (next: AtiSettings) => void;
  onToast: (msg: string) => void;
}

type FeedbackState = {
  status: 'info' | 'warning' | 'error' | 'success';
  title: string;
  description: string;
};

function formatCheckedAt(iso: string | null): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${yyyy}.${mm}.${dd} ${hh}:${mi}`;
}

function describeAtiError(err: unknown): FeedbackState {
  if (err instanceof AtiApiError) {
    if (err.code === 'NEEDS_KEY') {
      return {
        status: 'info',
        title: '연동 키 입력이 필요합니다',
        description: err.message,
      };
    }
    if (err.code === 'BAEUM_NO_TEACHER') {
      return {
        status: 'warning',
        title: 'ATIMATH 계정을 찾지 못했습니다',
        description: err.message,
      };
    }
    if (err.code === 'BAEUM_TEACHER_NOT_READY') {
      return {
        status: 'warning',
        title: 'ATIMATH에서 추가 확인이 필요합니다',
        description: err.message,
      };
    }
    if (err.code === 'CONSENT_REQUIRED') {
      return {
        status: 'info',
        title: '보호자 동의 확인이 필요합니다',
        description: '아래 ATIMATH 보호자 동의 확인 문구를 확인하고 체크한 뒤 계속해 주세요.',
      };
    }
    if (err.status === 503 || err.status === 0) {
      const msg = err.message || 'ATIMATH에 연결하지 못했습니다.';
      return {
        status: 'error',
        title: '일시적으로 연결하지 못했습니다',
        description: /잠시/.test(msg) ? msg : `${msg} 잠시 뒤 다시 시도해 주세요.`,
      };
    }
    return {
      status: 'error',
      title: 'ATIMATH 연동 오류',
      description: err.message,
    };
  }
  return {
    status: 'error',
    title: 'ATIMATH 연동 오류',
    description: err instanceof Error ? err.message : 'ATIMATH 연동 처리에 실패했습니다. 잠시 뒤 다시 시도해 주세요.',
  };
}

export function AtiSettingsCard({ settings, onChange, onToast }: AtiSettingsCardProps) {
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [defaultOnBusy, setDefaultOnBusy] = useState(false);
  const [keyActionBusy, setKeyActionBusy] = useState(false);

  const [showKeyForm, setShowKeyForm] = useState(false);
  const [keyInput, setKeyInput] = useState('');
  const [checkResult, setCheckResult] = useState<AtiCheck | null>(null);
  const [verifiedKey, setVerifiedKey] = useState<string | null>(null);

  const [pendingConsent, setPendingConsent] = useState<AtiConsent | null>(null);
  const [pendingConsentPatch, setPendingConsentPatch] = useState<AtiSettingsPatch | null>(null);
  const [consentChecked, setConsentChecked] = useState(false);

  const [confirmDisable, setConfirmDisable] = useState(false);
  const [confirmClearKey, setConfirmClearKey] = useState(false);
  const [feedback, setFeedback] = useState<FeedbackState | null>(null);

  // Reset transient confirmation prompts if enabled toggles externally
  useEffect(() => {
    setConfirmDisable(false);
    setConfirmClearKey(false);
  }, [settings.enabled]);

  if (!settings.available) return null;

  const resetCheckFlow = () => {
    setCheckResult(null);
    setVerifiedKey(null);
    setPendingConsent(null);
    setPendingConsentPatch(null);
    setConsentChecked(false);
  };

  const handleCheck = async (explicitKey?: string) => {
    const trimmedKey = explicitKey !== undefined ? explicitKey.trim() : undefined;
    if (explicitKey !== undefined && !trimmedKey) {
      setFeedback({
        status: 'warning',
        title: '연동 키를 입력해 주세요',
        description: "ATIMATH 설정에서 '배움잇다 연동 키'를 발급해 붙여넣으세요.",
      });
      return;
    }

    setChecking(true);
    setFeedback(null);
    setPendingConsent(null);
    setPendingConsentPatch(null);
    setConsentChecked(false);

    try {
      const res = await checkAtiLink(trimmedKey);
      if (!res.linked) {
        setCheckResult(null);
        setVerifiedKey(null);
        setShowKeyForm(true);
        setFeedback({
          status: 'warning',
          title: 'ATIMATH 계정을 찾지 못했습니다',
          description: "같은 구글 계정으로 ATIMATH에 가입했는지 확인하거나, ATIMATH 설정에서 '배움잇다 연동 키'를 발급해 붙여넣으세요.",
        });
        return;
      }

      setCheckResult(res);
      setVerifiedKey(trimmedKey ?? null);

      const needsConsent =
        res.consent.required &&
        (!settings.enabled ||
          !settings.consentAt ||
          settings.consentVersion !== res.consent.version);

      if (needsConsent) {
        setPendingConsent(res.consent);
        setPendingConsentPatch(
          trimmedKey ? { enabled: true, key: trimmedKey } : { enabled: true },
        );
      } else if (settings.enabled && !trimmedKey) {
        setFeedback({
          status: 'success',
          title: '연결이 정상입니다',
          description: `ATIMATH 계정: ${res.account.displayName || '확인됨'} · ${
            res.mode === 'google' ? '구글 계정으로 연결' : '연동 키로 연결'
          }`,
        });
      }
    } catch (err) {
      setCheckResult(null);
      setVerifiedKey(null);
      if (
        err instanceof AtiApiError &&
        (err.code === 'NEEDS_KEY' || err.code === 'BAEUM_NO_TEACHER')
      ) {
        setShowKeyForm(true);
      }
      setFeedback(describeAtiError(err));
    } finally {
      setChecking(false);
    }
  };

  const runSavePatch = async (
    patch: AtiSettingsPatch,
    successToast: string,
    opts?: { isKeyAction?: boolean },
  ) => {
    if (opts?.isKeyAction) setKeyActionBusy(true);
    else setSaving(true);
    setFeedback(null);
    try {
      const updated = await saveAtiSettings(patch);
      onChange(updated);
      setKeyInput('');
      setShowKeyForm(false);
      setConfirmDisable(false);
      setConfirmClearKey(false);
      resetCheckFlow();
      onToast(successToast);
    } catch (err) {
      if (err instanceof AtiApiError && err.code === 'CONSENT_REQUIRED' && err.consent) {
        setConfirmClearKey(false);
        setConfirmDisable(false);
        setPendingConsent(err.consent);
        setPendingConsentPatch(patch);
        setConsentChecked(false);
        setFeedback({
          status: 'info',
          title: '보호자 동의 확인이 필요합니다',
          description: 'ATIMATH 보호자 동의 확인 문구를 확인하고 체크한 뒤 다시 진행해 주세요.',
        });
      } else {
        if (
          err instanceof AtiApiError &&
          (err.code === 'NEEDS_KEY' || err.code === 'BAEUM_NO_TEACHER')
        ) {
          setShowKeyForm(true);
        }
        setFeedback(describeAtiError(err));
      }
    } finally {
      if (opts?.isKeyAction) setKeyActionBusy(false);
      else setSaving(false);
    }
  };

  const handleEnableOrSaveChecked = async () => {
    if (pendingConsent?.required && !consentChecked) {
      setFeedback({
        status: 'warning',
        title: '보호자 동의 확인 체크가 필요합니다',
        description: '위의 ATIMATH 보호자 동의 확인 문구에 체크해 주세요.',
      });
      return;
    }

    const basePatch: AtiSettingsPatch = pendingConsentPatch
      ? { ...pendingConsentPatch }
      : {
          enabled: true,
          ...(verifiedKey ? { key: verifiedKey } : {}),
        };

    const patch: AtiSettingsPatch =
      pendingConsent?.required && consentChecked
        ? { ...basePatch, consentVersion: pendingConsent.version }
        : basePatch;

    const msg = settings.enabled
      ? verifiedKey
        ? 'ATIMATH 연동 키를 변경했습니다.'
        : 'ATIMATH 연동 설정을 저장했습니다.'
      : 'ATIMATH 연동을 켰습니다.';

    await runSavePatch(patch, msg);
  };

  const handleToggleDefaultOn = async (checked: boolean) => {
    setDefaultOnBusy(true);
    setFeedback(null);
    try {
      const updated = await saveAtiSettings({ defaultOn: checked });
      onChange(updated);
      onToast(
        checked
          ? "새 영수증에 'ATIMATH 탐구로 풀기'를 기본으로 켭니다."
          : "새 영수증의 'ATIMATH 탐구로 풀기' 기본값을 껐습니다.",
      );
    } catch (err) {
      setFeedback(describeAtiError(err));
    } finally {
      setDefaultOnBusy(false);
    }
  };

  const handleDisable = async () => {
    await runSavePatch({ enabled: false }, 'ATIMATH 연동을 껐습니다.');
  };

  const handleClearKey = async () => {
    await runSavePatch(
      { key: null },
      settings.enabled
        ? '저장된 연동 키를 지우고 구글 계정 연결로 전환했습니다.'
        : '저장된 ATIMATH 연동 키를 지웠습니다.',
      { isKeyAction: true },
    );
  };

  const checkedDateLabel = formatCheckedAt(settings.checkedAt);
  const connectionModeLabel = settings.hasKey ? '연동 키로 연결' : '구글 계정으로 연결';
  const needsConsentTick = Boolean(pendingConsent?.required);
  const anyBusy = checking || saving || defaultOnBusy || keyActionBusy;

  const renderConsentBlock = (submitLabel: string) => {
    if (!pendingConsent) return null;
    return (
      <div className="ati-consent-box" data-ati-consent-box="true">
        <div className="ati-consent-kicker">보호자 동의 확인 (ATIMATH 제공 문구)</div>
        <div className="ati-consent-check-wrap">
          <CheckboxInput
            label={pendingConsent.text}
            value={consentChecked}
            isDisabled={anyBusy}
            onChange={(checked) => {
              setConsentChecked(checked);
              if (checked && feedback?.title === '보호자 동의 확인 체크가 필요합니다') {
                setFeedback(null);
              }
            }}
          />
        </div>
        <div className="ati-card-actions">
          <Button
            label={submitLabel}
            variant="primary"
            size="lg"
            isLoading={saving}
            isDisabled={anyBusy || (needsConsentTick && !consentChecked)}
            onClick={() => void handleEnableOrSaveChecked()}
          />
          <Button
            label="취소"
            variant="secondary"
            size="lg"
            isDisabled={anyBusy}
            onClick={() => {
              resetCheckFlow();
              setFeedback(null);
            }}
          />
        </div>
      </div>
    );
  };

  const renderKeyForm = (mode: 'enable' | 'change') => (
    <div className="ati-key-form" data-ati-key-form="true">
      <p className="hint" style={{ margin: 0 }}>
        ATIMATH 설정에서 &apos;배움잇다 연동 키&apos;를 발급해 붙여넣으세요.
      </p>
      <div>
        <label htmlFor="ati-link-key-input" className="field-label">
          배움잇다 연동 키
        </label>
        <input
          id="ati-link-key-input"
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={keyInput}
          disabled={anyBusy}
          onChange={(e) => {
            setKeyInput(e.target.value);
            if (verifiedKey !== null) {
              setCheckResult(null);
              setVerifiedKey(null);
              setPendingConsent(null);
              setPendingConsentPatch(null);
              setConsentChecked(false);
            }
          }}
          placeholder="atk1_..."
        />
      </div>
      <div className="ati-card-actions">
        <Button
          label="키로 연결 확인"
          variant="primary"
          size="lg"
          icon={<KeyRound size={15} />}
          isLoading={checking}
          isDisabled={anyBusy || !keyInput.trim()}
          onClick={() => void handleCheck(keyInput)}
        />
        <Button
          label={mode === 'change' ? '닫기' : '취소'}
          variant="secondary"
          size="lg"
          isDisabled={anyBusy}
          onClick={() => {
            setShowKeyForm(false);
            setKeyInput('');
            resetCheckFlow();
            setFeedback(null);
          }}
        />
      </div>
    </div>
  );

  return (
    <div className="card ati-settings-card" data-ati-settings-card="true">
      <div className="ati-card-head">
        <h3>
          <AtiMark size="compact" />
          <span>ATIMATH 연동</span>
        </h3>
        <Badge
          label={settings.enabled ? '연동 켜짐' : '연동 꺼짐'}
          variant={settings.enabled ? 'success' : 'neutral'}
        />
      </div>

      {!settings.enabled ? (
        <div className="ati-card-body">
          <p className="hint" style={{ margin: 0 }}>
            영수증 문항을 ATIMATH 탐구로도 풀 수 있고, 학생의 제출과 필기가 이 영수증에 자동으로 저장됩니다.
          </p>

          {settings.hasKey && settings.keyMask && (
            <div className="ati-key-row">
              <div className="ati-key-meta">
                <span className="hint">저장된 연동 키</span>
                <code className="personal-key-mask">{settings.keyMask}</code>
              </div>
              {!confirmClearKey ? (
                <Button
                  label="연동 키 지우기"
                  variant="ghost"
                  size="sm"
                  icon={<Trash2 size={14} />}
                  isDisabled={anyBusy}
                  onClick={() => setConfirmClearKey(true)}
                />
              ) : (
                <div className="ati-inline-confirm-btns">
                  <Button
                    label="지우기 확인"
                    variant="destructive"
                    size="sm"
                    isLoading={keyActionBusy}
                    onClick={() => void handleClearKey()}
                  />
                  <Button
                    label="취소"
                    variant="secondary"
                    size="sm"
                    isDisabled={anyBusy}
                    onClick={() => setConfirmClearKey(false)}
                  />
                </div>
              )}
            </div>
          )}

          <div className="ati-card-actions">
            <Button
              label="연결 확인"
              variant="primary"
              size="lg"
              icon={<RefreshCw size={15} />}
              isLoading={checking && !showKeyForm}
              isDisabled={anyBusy}
              onClick={() => void handleCheck()}
            />
            {!showKeyForm && (
              <Button
                label="연동 키로 연결"
                variant="secondary"
                size="lg"
                icon={<KeyRound size={15} />}
                isDisabled={anyBusy}
                onClick={() => {
                  setShowKeyForm(true);
                  setFeedback(null);
                }}
              />
            )}
          </div>

          {showKeyForm && renderKeyForm('enable')}

          {checkResult?.linked && (
            <div className="ati-verified-box" data-ati-check-result="true">
              <div className="ati-verified-line">
                <CheckCircle2 size={16} aria-hidden="true" />
                <strong>
                  ATIMATH 계정: {checkResult.account.displayName || '확인됨'} ·{' '}
                  {checkResult.mode === 'google' ? '구글 계정으로 연결' : '연동 키로 연결'}
                </strong>
              </div>

              {pendingConsent?.required ? (
                renderConsentBlock('연동 켜기')
              ) : (
                <div className="ati-card-actions">
                  <Button
                    label="연동 켜기"
                    variant="primary"
                    size="lg"
                    isLoading={saving}
                    isDisabled={anyBusy}
                    onClick={() => void handleEnableOrSaveChecked()}
                  />
                  <Button
                    label="취소"
                    variant="secondary"
                    size="lg"
                    isDisabled={anyBusy}
                    onClick={() => {
                      resetCheckFlow();
                      setFeedback(null);
                    }}
                  />
                </div>
              )}
            </div>
          )}

          {!checkResult?.linked && pendingConsent?.required && renderConsentBlock('동의 후 연동 켜기')}
        </div>
      ) : (
        <div className="ati-card-body">
          <div className="ati-status-strip" data-ati-status-strip="true">
            <div className="ati-status-info">
              <div className="ati-status-line">
                <CheckCircle2 size={16} aria-hidden="true" />
                <strong>
                  ATIMATH 계정: {settings.accountLabel || '연결됨'} · {connectionModeLabel}
                </strong>
              </div>
              {checkedDateLabel && (
                <span className="hint">마지막 확인: {checkedDateLabel}</span>
              )}
            </div>
            <Button
              label="연결 다시 확인"
              variant="secondary"
              size="sm"
              icon={<RefreshCw size={14} />}
              isLoading={checking && !showKeyForm}
              isDisabled={anyBusy}
              onClick={() => void handleCheck()}
            />
          </div>

          <div className="ati-default-switch-box">
            <Switch
              label="새 영수증에 'ATIMATH 탐구로 풀기' 기본으로 켜기"
              description="켜 두면 풀 문항이 있는 새 영수증을 발급할 때 「ATIMATH 탐구로 풀기」가 기본으로 켜져 있습니다. 발급 창에서 영수증마다 바꿀 수 있습니다."
              value={settings.defaultOn}
              isLoading={defaultOnBusy}
              isDisabled={anyBusy}
              onChange={(checked) => void handleToggleDefaultOn(checked)}
            />
          </div>

          <div className="ati-key-section">
            {settings.hasKey ? (
              <div className="ati-key-row">
                <div className="ati-key-meta">
                  <span className="field-label" style={{ margin: 0 }}>저장된 연동 키</span>
                  <code className="personal-key-mask">{settings.keyMask || '등록됨'}</code>
                </div>
                <div className="ati-key-row-actions">
                  <Button
                    label="연동 키 바꾸기"
                    variant="secondary"
                    size="sm"
                    icon={<KeyRound size={14} />}
                    isDisabled={anyBusy}
                    onClick={() => {
                      setShowKeyForm((v) => !v);
                      setConfirmClearKey(false);
                      setFeedback(null);
                    }}
                  />
                  {!confirmClearKey && (
                    <Button
                      label="연동 키 지우기"
                      variant="ghost"
                      size="sm"
                      icon={<Trash2 size={14} />}
                      isDisabled={anyBusy}
                      onClick={() => {
                        setConfirmClearKey(true);
                        setShowKeyForm(false);
                        setFeedback(null);
                      }}
                    />
                  )}
                </div>
              </div>
            ) : (
              <div className="ati-key-row">
                <span className="hint">구글 계정으로 자동 연결 중입니다. 다른 ATIMATH 계정을 쓰려면 연동 키를 등록하세요.</span>
                <Button
                  label="연동 키 등록"
                  variant="secondary"
                  size="sm"
                  icon={<KeyRound size={14} />}
                  isDisabled={anyBusy}
                  onClick={() => {
                    setShowKeyForm((v) => !v);
                    setFeedback(null);
                  }}
                />
              </div>
            )}

            {confirmClearKey && (
              <div className="ati-confirm-box" data-ati-clear-key-confirm="true">
                <Banner
                  status="warning"
                  title="저장된 연동 키를 지울까요?"
                  description={
                    settings.canUseGoogle
                      ? '키를 지우면 같은 구글 계정으로 자동 연결을 시도합니다.'
                      : '이 계정은 구글 로그인이 아니어서 연동 키를 지우면 연동을 유지할 수 없습니다. 새 키로 바꾸거나 연동을 먼저 꺼 주세요.'
                  }
                  endContent={
                    <div className="ati-inline-confirm-btns">
                      <Button
                        label="키 지우기 확인"
                        variant="destructive"
                        size="sm"
                        isLoading={keyActionBusy}
                        onClick={() => void handleClearKey()}
                      />
                      <Button
                        label="취소"
                        variant="secondary"
                        size="sm"
                        isDisabled={anyBusy}
                        onClick={() => setConfirmClearKey(false)}
                      />
                    </div>
                  }
                />
              </div>
            )}

            {showKeyForm && renderKeyForm('change')}

            {checkResult?.linked && verifiedKey && (
              <div className="ati-verified-box" data-ati-check-result="true">
                <div className="ati-verified-line">
                  <CheckCircle2 size={16} aria-hidden="true" />
                  <strong>
                    ATIMATH 계정: {checkResult.account.displayName || '확인됨'} · 연동 키로 연결
                  </strong>
                </div>
                {pendingConsent?.required ? (
                  renderConsentBlock('동의 후 새 키 저장')
                ) : (
                  <div className="ati-card-actions">
                    <Button
                      label="새 키 저장"
                      variant="primary"
                      size="lg"
                      isLoading={saving}
                      isDisabled={anyBusy}
                      onClick={() => void handleEnableOrSaveChecked()}
                    />
                    <Button
                      label="취소"
                      variant="secondary"
                      size="lg"
                      isDisabled={anyBusy}
                      onClick={() => {
                        resetCheckFlow();
                        setShowKeyForm(false);
                        setKeyInput('');
                      }}
                    />
                  </div>
                )}
              </div>
            )}

            {!verifiedKey && pendingConsent?.required && renderConsentBlock('동의 후 연동 유지')}
          </div>

          <div className="ati-disable-section">
            {!confirmDisable ? (
              <Button
                label="연동 끄기"
                variant="secondary"
                size="md"
                icon={<Unlink size={15} />}
                isDisabled={anyBusy}
                onClick={() => {
                  setConfirmDisable(true);
                  setConfirmClearKey(false);
                }}
              />
            ) : (
              <div className="ati-confirm-box" data-ati-disable-confirm="true">
                <Banner
                  status="warning"
                  title="ATIMATH 연동을 끌까요?"
                  description="연동을 끄면 새 영수증은 물론 이미 발급한 영수증의 ati 버튼도 사라집니다. 학생이 이미 제출한 답과 필기는 영수증에 그대로 남습니다."
                  endContent={
                    <div className="ati-inline-confirm-btns">
                      <Button
                        label="연동 끄기 확인"
                        variant="destructive"
                        size="sm"
                        isLoading={saving}
                        onClick={() => void handleDisable()}
                      />
                      <Button
                        label="취소"
                        variant="secondary"
                        size="sm"
                        isDisabled={anyBusy}
                        onClick={() => setConfirmDisable(false)}
                      />
                    </div>
                  }
                />
              </div>
            )}
          </div>
        </div>
      )}

      {feedback && (
        <div style={{ marginTop: 12 }} data-ati-feedback={feedback.status}>
          <Banner
            status={feedback.status}
            title={feedback.title}
            description={feedback.description}
          />
        </div>
      )}
    </div>
  );
}
