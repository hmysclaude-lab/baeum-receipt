import { useEffect, useState } from 'react';
import type { ItemIllustration, PublicItemIllustration } from '../../lib/illustration/types.ts';
import { useIllustrationUrl } from '../../lib/illustration/useIllustrationUrl.ts';

export interface IllustrationImageProps {
  illustration: Pick<ItemIllustration | PublicItemIllustration, 'id' | 'alt' | 'width' | 'height' | 'dataUrl'>;
  receiptToken?: string | null;
  className?: string;
}

export function IllustrationImage({ illustration, receiptToken, className }: IllustrationImageProps) {
  const { url, loading, error } = useIllustrationUrl(illustration, { receiptToken });
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [url, illustration.id]);

  const figureClass = className ? `exam-illustration-figure ${className}` : 'exam-illustration-figure';

  if (url && !imgFailed) {
    return (
      <figure className={figureClass}>
        <img
          src={url}
          alt={illustration.alt}
          width={illustration.width}
          height={illustration.height}
          draggable={false}
          loading="eager"
          onError={() => setImgFailed(true)}
        />
      </figure>
    );
  }

  const aspectRatio = `${illustration.width || 900} / ${illustration.height || 600}`;
  if (loading && !error) {
    return (
      <figure className={`${figureClass} is-loading`} aria-busy="true">
        <div className="exam-illustration-placeholder" style={{ aspectRatio }} role="status">
          삽화를 불러오는 중…
        </div>
      </figure>
    );
  }

  return (
    <figure className={`${figureClass} is-error`}>
      <div className="exam-illustration-placeholder" style={{ aspectRatio }} role="img" aria-label={illustration.alt}>
        삽화를 표시하지 못했습니다.
      </div>
    </figure>
  );
}
