import { ArrowRight, ExternalLink, Loader2 } from 'lucide-react';

export interface AtiButtonProps {
  /** Visible button label, e.g. 'ati에서 풀기', 'ati에서 이어서 보기', '탐구에서 보기'. */
  label: string;
  /** 'primary': student hero CTA (>= 52px tall); 'compact': teacher toolbar/row button (>= 44px touch target). */
  size?: 'primary' | 'compact';
  /** Screen-reader expanded description (e.g. 'ATIMATH 탐구에서 풀기'). Never include student tokens here. */
  ariaLabel?: string;
  /** Disables interaction and shows a spinner while opening ATIMATH. */
  loading?: boolean;
  disabled?: boolean;
  /** Student flow click handler (calls openAtiForReceipt then window.location.assign). */
  onClick?: () => void;
  /** Teacher dashboard link only (never pass student entry URLs with tokens via href). */
  href?: string;
  target?: '_blank' | '_self';
  rel?: string;
  className?: string;
  /** Optional item identifier for data-ati-item attribute. */
  dataItem?: string;
}

/** Green rounded-square mark with a white serif lowercase 'a' matching ATIMATH's emblem. */
export function AtiMark({ size = 'primary' }: { size?: 'primary' | 'compact' }) {
  return (
    <span className={`ati-mark is-${size}`} aria-hidden="true">
      a
    </span>
  );
}

export function AtiButton({
  label,
  size = 'primary',
  ariaLabel,
  loading = false,
  disabled = false,
  onClick,
  href,
  target,
  rel,
  className = '',
  dataItem,
}: AtiButtonProps) {
  const isDisabled = disabled || loading;
  const resolvedAriaLabel = ariaLabel ?? (size === 'primary' ? `ATIMATH 탐구에서 ${label.replace(/^ati에서\s*/i, '')}` : `ATIMATH ${label}`);
  const classes = `ati-btn is-${size}${loading ? ' is-loading' : ''}${className ? ` ${className}` : ''}`;

  const content = (
    <>
      <AtiMark size={size} />
      <span className="ati-btn-label">{label}</span>
      {loading ? (
        <Loader2 size={size === 'primary' ? 18 : 15} className="ati-btn-spin" aria-hidden="true" />
      ) : href && target === '_blank' ? (
        <ExternalLink size={size === 'primary' ? 17 : 14} className="ati-btn-tail" aria-hidden="true" />
      ) : size === 'primary' ? (
        <ArrowRight size={18} className="ati-btn-tail" aria-hidden="true" />
      ) : null}
    </>
  );

  if (href && !isDisabled) {
    const resolvedRel = target === '_blank' ? (rel ?? 'noopener noreferrer') : rel;
    return (
      <a
        href={href}
        target={target}
        rel={resolvedRel}
        className={classes}
        aria-label={resolvedAriaLabel}
        data-ati-button={size}
        data-ati-item={dataItem}
        onClick={onClick}
      >
        {content}
      </a>
    );
  }

  return (
    <button
      type="button"
      className={classes}
      aria-label={resolvedAriaLabel}
      aria-busy={loading || undefined}
      disabled={isDisabled}
      data-ati-button={size}
      data-ati-item={dataItem}
      onClick={onClick}
    >
      {content}
    </button>
  );
}
