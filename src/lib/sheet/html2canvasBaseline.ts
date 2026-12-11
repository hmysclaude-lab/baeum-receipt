/**
 * The words of an html2canvas picture on their own baseline, for both pictures the app draws: the receipt's
 * 「PNG 저장」 (ReceiptModal) and the sheet's 「그림으로 저장」 (exportPng.ts). Browser only; no import, so the receipt
 * window does not load the sheet's stylesheets with it.
 *
 * html2canvas 1.4.1 finds the baseline of each font with a 1 × 1 image that it puts in a hidden, nowrap box at the
 * end of the page's own body (FontMetrics.parseMetrics) and expects to sit inline on the baseline of a sample text.
 * The Astryx reset makes every image a block (`:where(img) { display: block }`, not scoped to a theme), which puts
 * the probe under the text: every word was drawn about half an em lower than on screen (measured on the local
 * stack: 6.7 px for the receipt's 13 px text, 17.5 units on the sheet). While one picture is drawn the probe is
 * inline again. Nothing else on the page matches the selector, and the rule is gone as soon as the picture is.
 */

/** The probe as html2canvas 1.4.1 builds it (tests/sheet.test.ts checks this against the installed package). */
export const HTML2CANVAS_PROBE_SELECTOR =
  'body > div[style*="visibility: hidden"][style*="white-space: nowrap"] > img[width="1"][height="1"]';

/** Runs `draw` (one html2canvas call) with html2canvas's baseline probe inline, and takes the rule away after. */
export async function withHtml2canvasBaseline<T>(draw: () => Promise<T>): Promise<T> {
  if (typeof document === 'undefined' || !document.head) return draw();
  const style = document.createElement('style');
  style.setAttribute('data-html2canvas-baseline', '');
  style.textContent = `${HTML2CANVAS_PROBE_SELECTOR} { display: inline !important; }`;
  document.head.appendChild(style);
  try {
    return await draw();
  } finally {
    style.remove();
  }
}
