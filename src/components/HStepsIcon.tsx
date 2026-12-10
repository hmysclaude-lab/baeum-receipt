const STAGE_LABELS = {
  human: 'Human 교사 주도',
  scan: 'Scan 출발점 진단',
  teaching: 'Teaching 수업 실행',
  express: 'Express 사고 드러내기',
  feedback: 'Personalized 맞춤 피드백',
  reflect: 'Self-reflection 성찰 및 문항 재구성',
} as const;

export type HStepsIconKey = keyof typeof STAGE_LABELS;

export function HStepsIcon({
  stage,
  size = 34,
  className = '',
  decorative = true,
}: {
  stage: HStepsIconKey;
  size?: number;
  className?: string;
  decorative?: boolean;
}) {
  return (
    <img
      src={`/icons/hsteps/${stage}.webp`}
      alt={decorative ? '' : STAGE_LABELS[stage]}
      aria-hidden={decorative ? 'true' : undefined}
      width={size}
      height={size}
      decoding="async"
      className={`hsteps-stage-icon ${className}`.trim()}
    />
  );
}
