import { useMemo } from "react";
import { gateFigure } from "./gate";
import { sceneSvg, svgDataUrl } from "./render";
import { applyFigurePresentation, readFigurePresentation } from "./presentation";

/**
 * A media block's checked figure (config.figure, ati-figure/1). Drawn from the spec every time, as an SVG image: crisp at any
 * zoom and the same in every browser. A spec that does not pass the gate is never drawn; the block shows its stored picture
 * (config.url, the raster made when the figure was added) or a notice instead.
 */
export function FigureView({ figure, presentation, fallbackUrl, caption, alt = "" }: { figure: unknown; presentation?: unknown; fallbackUrl: string; caption: string; alt?: string }) {
  const drawn = useMemo(() => {
    // The gate never throws; drawing is guarded too, so a figure can never take the screen down with it.
    try {
      const result = gateFigure(figure);
      if (!result.ok) return null;
      const safe = readFigurePresentation(presentation, figure, result.scene);
      const scene = applyFigurePresentation(result.scene, safe);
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
