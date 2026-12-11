import { useMemo, type ComponentProps } from 'react';
import type { FigureView } from '../../lib/figure/FigureView.tsx';
import { gateFigure } from '../../lib/figure/gate.ts';
import { sceneSvg, svgDataUrl } from '../../lib/figure/render.ts';
import { applyFigurePresentation, readFigurePresentation } from '../../lib/figure/presentation.ts';
import { cutNestedFills } from '../../lib/figure/baeumScene.ts';

/**
 * The shared FigureView (src/lib/figure/FigureView.tsx, byte-identical with ATIMATH, not edited here) with one step
 * added, 배움잇다's rule 「겹친 채움은 뺀다」: a filled shape wholly inside another filled shape is drawn as a white hole
 * (`cutNestedFills`, src/lib/figure/baeumScene.ts). Same props, same markup, same fallback; a figure without nested
 * fills gives exactly the element FigureView gives, and the picture is `baeumFigureSvg(figure, presentation)`.
 */
export function BaeumFigureView({ figure, presentation, fallbackUrl, caption, alt = '' }: ComponentProps<typeof FigureView>) {
  const drawn = useMemo(() => {
    // The gate never throws; drawing is guarded too, so a figure can never take the screen down with it.
    try {
      const result = gateFigure(figure);
      if (!result.ok) return null;
      const safe = readFigurePresentation(presentation, figure, result.scene);
      const scene = cutNestedFills(applyFigurePresentation(result.scene, safe));
      return { src: svgDataUrl(sceneSvg(scene)), alt: [alt.trim() || result.spec.caption, ...safe.annotations.map(item => item.text)].filter(Boolean).join(' / '), width: scene.width, height: scene.height };
    } catch { return null; }
  }, [figure, presentation, alt]);
  if (!drawn && !fallbackUrl)
    return <p className="ac-field-error" role="alert">그림의 값과 범위를 확인하세요.</p>;
  return (
    <figure className="ac-media ac-figure">
      {drawn
        ? <img src={drawn.src} alt={drawn.alt} width={drawn.width} height={drawn.height} draggable={false} />
        : <img src={fallbackUrl} alt={alt || caption} />}
      {caption && <figcaption>{caption}</figcaption>}
    </figure>
  );
}
