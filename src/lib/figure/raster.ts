/**
 * The picture stored beside a figure spec in a media block's `url`: the same SVG drawn at twice its size into a webp (png where
 * the browser cannot encode webp, e.g. Safari). Everything that reads a media block's picture keeps working — pen annotation
 * snapshots, AI requests that send the screen's image, tabs still running an older app — while new tabs draw the spec itself.
 * Browser only (canvas).
 */
import { gateFigure } from "./gate";
import { sceneSvg, svgDataUrl } from "./render";
import { applyFigurePresentation, readFigurePresentation } from "./presentation";

const MAX_CHARS = 350_000;
export async function figureRaster(figure: unknown, scale = 2, presentation?: unknown): Promise<string> {
  const result = gateFigure(figure);
  if (!result.ok) throw Error(`그림을 확인하지 못했습니다: ${result.errors[0]}`);
  const image = new Image();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("그림을 그리는 시간이 초과되었습니다.")), 10_000);
    image.onload = () => { clearTimeout(timer); resolve(); };
    image.onerror = () => { clearTimeout(timer); reject(Error("그림을 그리지 못했습니다.")); };
    image.src = svgDataUrl(sceneSvg(applyFigurePresentation(result.scene, readFigurePresentation(presentation, figure, result.scene))));
  });
  for (const k of [scale, 1.5, 1]) {
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(result.scene.width * k);
    canvas.height = Math.round(result.scene.height * k);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw Error("그림 변환을 시작하지 못했습니다.");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    const webp = canvas.toDataURL("image/webp", 0.9);
    const value = webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/png");
    if (value.length <= MAX_CHARS) return value;
  }
  throw Error("그림이 저장 한도를 넘습니다.");
}
