import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { AiFeature } from '../../types/domain.ts';
import { clientAiTimeoutMs } from '../../lib/aiFeatureProfiles.ts';

export interface AiProgressBannerProps {
  active: boolean;
  title: string;
  subtitle?: string;
  stageHint?: string;
  feature?: AiFeature;
}

function formatElapsed(totalSeconds: number): string {
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `경과 ${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatBudgetGuide(feature: AiFeature): string {
  const maxSec = Math.round(clientAiTimeoutMs(feature) / 1000);
  const halfMinSteps = Math.max(2, Math.round(maxSec / 30));
  const wholeMin = Math.floor(halfMinSteps / 2);
  const hasHalf = halfMinSteps % 2 === 1;
  const maxLabel = hasHalf ? `최대 약 ${wholeMin}분 30초` : `최대 약 ${wholeMin}분`;
  const typical = feature === 'express' || feature === 'reconstruct' ? '보통 25~60초' : '보통 20~30초';
  return `${typical}, ${maxLabel}`;
}

export function AiProgressBanner({ active, title, subtitle, stageHint, feature = 'scan' }: AiProgressBannerProps) {
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    if (!active) {
      setElapsed(0);
      return;
    }
    setElapsed(0);
    const timer = window.setInterval(() => {
      setElapsed((prev) => prev + 1);
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [active]);

  if (!active) return null;

  const budgetGuide = formatBudgetGuide(feature);
  const phaseMessage =
    elapsed < 15
      ? stageHint || `문제 구조와 2022 개정 교육과정 성취기준을 분석하고 있습니다. (${budgetGuide})`
      : elapsed < 40
        ? `AI가 풀이와 답을 검토하고 있습니다. (${budgetGuide})`
        : `복잡한 풀이·사진이나 심층 추론은 시간이 다소 걸릴 수 있습니다(${budgetGuide}). 다른 화면으로 이동해도 완료된 결과는 AI 알림에서 다시 열 수 있어요.`;

  return (
    <div className="ai-progress-card" role="status" aria-live="polite" aria-busy="true">
      <div className="ai-progress-head">
        <div className="ai-progress-title">
          <Loader2 size={18} className="ai-progress-spin" aria-hidden="true" />
          <span>{title}</span>
        </div>
        <span className="ai-progress-timer" aria-live="off">
          {formatElapsed(elapsed)}
        </span>
      </div>
      {subtitle && <p className="ai-progress-desc">{subtitle}</p>}
      <p className="ai-progress-desc">{phaseMessage}</p>
      <div className="ai-progress-bar" aria-hidden="true">
        <div className="ai-progress-bar-fill" />
      </div>
    </div>
  );
}
