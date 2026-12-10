export type HStepsIconKey = 'human' | 'scan' | 'teaching' | 'express' | 'feedback' | 'reflect';

const ICON_META: Record<HStepsIconKey, { src: string; letter: string; label: string }> = {
  human: { src: '/icons/hsteps/h-human.png', letter: 'H', label: 'Human 교사 주도' },
  scan: { src: '/icons/hsteps/s-scan.png', letter: 'S', label: 'Scan 출발점 진단' },
  teaching: { src: '/icons/hsteps/t-teaching.png', letter: 'T', label: 'Teaching 수업 실행' },
  express: { src: '/icons/hsteps/e-express.png', letter: 'E', label: 'Express 사고 드러내기' },
  feedback: { src: '/icons/hsteps/p-personalized.png', letter: 'P', label: 'Personalized 맞춤 피드백' },
  reflect: { src: '/icons/hsteps/s-reflect.png', letter: 'S', label: 'Self-reflection 성찰 및 문항 재구성' },
};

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
  const meta = ICON_META[stage];
  return (
    <img
      src={meta.src}
      alt={decorative ? '' : meta.label}
      aria-hidden={decorative ? 'true' : undefined}
      width={size}
      height={size}
      decoding="async"
      className={`hsteps-stage-icon ${className}`.trim()}
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.285),
        flex: 'none',
        display: 'block',
        objectFit: 'cover',
      }}
    />
  );
}
