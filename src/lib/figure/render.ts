/**
 * Scene → SVG text. Every string that came from the model (labels, caption) is escaped here; the browser shows the result as an
 * <img> data URL, so even a mistake in escaping could not run anything. Strokes are black, auxiliary lines dashed, one light tint.
 */
import type { FigureScene } from './layout.ts';
import { RUN_SMALL } from './text.ts';

const esc = (value: string) => value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
const n = (value: number) => (Math.round(value * 100) / 100).toString();
const WIDTH = { main: 1.6, aux: 1.3, axis: 1.2, grid: 0.6, curve: 1.9, mark: 1.2 } as const;
const LABEL_COLORS = { ink: '#111', red: '#c8372a', blue: '#2f65d8', green: '#2f7a3f' } as const;
const FONT = "'Times New Roman','Nanum Myeongjo','AppleMyungjo','Batang',serif";

export function sceneSvg(scene: FigureScene): string {
  const v = scene.viewBox, out: string[] = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${n(v.x)} ${n(v.y)} ${n(v.w)} ${n(v.h)}" width="${scene.width}" height="${scene.height}" font-family="${esc(FONT)}">`);
  out.push(`<title>${esc(scene.caption)}</title>`);
  out.push(`<rect x="${n(v.x)}" y="${n(v.y)}" width="${n(v.w)}" height="${n(v.h)}" fill="#fff"/>`);
  if (scene.clipRect) out.push(`<defs><clipPath id="plot"><rect x="${n(scene.clipRect.x)}" y="${n(scene.clipRect.y)}" width="${n(scene.clipRect.w)}" height="${n(scene.clipRect.h)}"/></clipPath></defs>`);
  const clip = (on: boolean) => on && scene.clipRect ? ' clip-path="url(#plot)"' : '';
  for (const s of scene.strokes.filter(s => s.role === 'grid')) out.push(`<path d="${s.d}" fill="none" stroke="#d6d6d6" stroke-width="${WIDTH.grid}"/>`);
  for (const f of scene.fills) out.push(`<path d="${f.d}" fill="#d9d9d9" fill-opacity="0.75" stroke="none"${clip(f.clip)}/>`);
  for (const s of scene.strokes.filter(s => s.role !== 'grid'))
    out.push(`<path${s.lengthArc ? ` data-length-arc="${esc(s.lengthArc)}"` : ''} d="${s.d}" fill="none" stroke="#111" stroke-width="${WIDTH[s.role]}" stroke-linejoin="round" stroke-linecap="round"${s.dashed ? ' stroke-dasharray="5 4"' : ''}${clip(s.clip)}/>`);
  for (const a of scene.arrows)
    out.push(`<path d="M0 0 L-9 -4 L-7 0 L-9 4 Z" fill="#111" transform="translate(${n(a.x)} ${n(a.y)}) rotate(${n(a.angle)})"/>`);
  for (const d of scene.dots) out.push(`<circle cx="${n(d.x)}" cy="${n(d.y)}" r="${d.open ? 3.2 : 2.8}" fill="${d.open ? '#fff' : '#111'}" stroke="#111" stroke-width="1.3"/>`);
  for (const label of scene.labels) {
    const b = label.box, base = b.y + b.h / 2 + label.size * 0.34;
    if (label.background) out.push(`<rect x="${n(b.x - 1)}" y="${n(b.y)}" width="${n(b.w + 2)}" height="${n(b.h)}" fill="#fff"/>`);
    const spans: string[] = [];
    let lift = 0;
    for (const run of label.runs) {
      const target = run.shift === 1 ? -label.size * 0.38 : run.shift === -1 ? label.size * 0.22 : 0, dy = target - lift;
      lift = target;
      spans.push(`<tspan${dy ? ` dy="${n(dy)}"` : ''}${run.shift ? ` font-size="${n(label.size * RUN_SMALL)}"` : ''}${run.italic ? ' font-style="italic"' : ''}${run.over ? ' text-decoration="overline"' : ''}>${esc(run.text)}</tspan>`);
    }
    out.push(`<text x="${n(b.x + b.w / 2)}" y="${n(base)}" font-size="${label.size}" text-anchor="middle" fill="${LABEL_COLORS[label.color ?? 'ink']}"${label.bold ? ' font-weight="700"' : ''}>${spans.join('')}</text>`);
  }
  out.push('</svg>');
  return out.join('');
}

/** base64 of UTF-8 text without Buffer (browser and Deno). */
function base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
export const svgDataUrl = (svg: string) => `data:image/svg+xml;base64,${base64(svg)}`;
