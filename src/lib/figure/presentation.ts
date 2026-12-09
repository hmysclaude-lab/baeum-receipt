/** Display-only edits. The checked construction and its mathematical labels stay untouched. */
import type { Box, FigureScene, LengthAnchor, SceneLabel, SceneStroke } from './layout.ts';
import { labelRuns, runsWidth, type Run } from './text.ts';

export type FigurePresentation = {
  schemaVersion: 'ati-figure-presentation/2';
  sourceKey: string;
  labelOffsets: Record<string, { dx: number; dy: number }>;
  lockedLabels: string[];
  lengthArcs: string[];
  /** Coordinates are the centre of the whole text block, in scene viewBox units. */
  annotations: Array<{ id: string; text: string; x: number; y: number; size: number;
    notation: 'math' | 'plain'; bold: boolean; color: 'ink' | 'red' | 'blue' | 'green'; background: boolean; locked: boolean }>;
};
const VERSION = 'ati-figure-presentation/2';
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  && Object.values(Object.getOwnPropertyDescriptors(value)).every(descriptor => 'value' in descriptor);
const finite = (value: unknown, fallback: number) => typeof value === 'number' && Number.isFinite(value) ? value : fallback;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(Math.max(min, max), value));
const round = (value: number) => Math.round(value * 1000) / 1000;
const plainRun = (text: string): Run[] => [{ text, shift: 0, italic: false, over: false }];

/**
 * Stable across JSON key order, but bound to every source value. Bump the fp1 prefix when the layout's ID/coordinate basis
 * changes, so old offsets cannot silently move onto a different layout. This is an edit identity, not a security signature.
 */
export function figureSourceKey(figure: unknown): string {
  let remaining = 20_000;
  const seen = new Set<object>();
  const canonical = (value: unknown, depth: number): string => {
    if (--remaining < 0 || depth > 30) throw Error('source too large');
    if (value === null || value === undefined) return 'null';
    if (typeof value === 'string') { if (value.length > 100_000) throw Error('source too large'); return JSON.stringify(value); }
    if (typeof value === 'boolean') return String(value);
    if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
    if (typeof value !== 'object' || seen.has(value)) throw Error('invalid source');
    seen.add(value);
    const text = Array.isArray(value)
      ? `[${value.map(item => canonical(item, depth + 1)).join(',')}]`
      : `{${Object.keys(value).sort().filter(key => (value as Record<string, unknown>)[key] !== undefined)
        .map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key], depth + 1)}`).join(',')}}`;
    seen.delete(value);
    if (text.length > 350_000) throw Error('source too large');
    return text;
  };
  try {
    const text = canonical(figure, 0);
    let a = 0x811c9dc5, b = 0x9e3779b9;
    for (let i = 0; i < text.length; i++) {
      a = Math.imul(a ^ text.charCodeAt(i), 0x01000193);
      b = Math.imul(b ^ text.charCodeAt(i), 0x85ebca6b);
    }
    return `fp1:${text.length}:${(a >>> 0).toString(16).padStart(8, '0')}${(b >>> 0).toString(16).padStart(8, '0')}`;
  } catch { return 'fp1:invalid'; }
}

export function emptyFigurePresentation(figure: unknown): FigurePresentation {
  return { schemaVersion: VERSION, sourceKey: figureSourceKey(figure), labelOffsets: {}, lockedLabels: [], lengthArcs: [], annotations: [] };
}

function clampBox(box: Box, frame: Box): Box {
  return { ...box, x: clamp(box.x, frame.x, frame.x + frame.w - box.w), y: clamp(box.y, frame.y, frame.y + frame.h - box.h) };
}

/** Parse first, then wrap styled runs so scripts and overlines survive a line break. Pure on browser and Edge. */
export function annotationLayout(text: string, requestedSize: number, frame: Box, notation: 'math' | 'plain' = 'math', bold = false) {
  const maxWidth = Math.max(1, frame.w - 4), maxHeight = Math.max(1, frame.h - 4);
  const source = notation === 'plain' ? plainRun(text) : labelRuns(text);
  const weight = bold ? 1.08 : 1;
  const widthOf = (runs: Run[], size: number) => runsWidth(runs, size) * weight;
  const wrap = (size: number) => {
    const lines: Run[][] = []; let line: Run[] = [];
    for (const run of source) for (const char of run.text) {
      const next = { ...run, text: char };
      if (line.length && widthOf([...line, next], size) > maxWidth) { lines.push(line); line = []; }
      const last = line[line.length - 1];
      if (last && last.shift === run.shift && last.over === run.over && last.italic === run.italic) last.text += char;
      else line.push(next);
    }
    if (line.length) lines.push(line);
    return lines;
  };
  // Keep v1 plain text geometry unchanged. Math gets extra space for scripts and overlines.
  const leading = notation === 'plain' ? 1.2 : 1.5;
  let size = Math.min(requestedSize, maxHeight / leading), lines = wrap(size);
  for (let i = 0; i < 12 && lines.length * size * leading > maxHeight; i++) {
    size *= Math.min(0.9, maxHeight / (lines.length * size * leading)); lines = wrap(size);
  }
  const lineHeight = size * leading;
  return { size, lines, lineHeight, width: Math.max(...lines.map(line => widthOf(line, size)), 0), height: lines.length * lineHeight, weight };
}

function normalize(value: unknown, sourceKey: string, scene: FigureScene): FigurePresentation {
  const empty: FigurePresentation = { schemaVersion: VERSION, sourceKey, labelOffsets: {}, lockedLabels: [], lengthArcs: [], annotations: [] };
  if (!object(value) || (value.schemaVersion !== VERSION && value.schemaVersion !== 'ati-figure-presentation/1') || value.sourceKey !== sourceKey) return empty;
  const frame = scene.viewBox;
  if (![frame.x, frame.y, frame.w, frame.h].every(Number.isFinite) || frame.w <= 0 || frame.h <= 0) return empty;
  const legacy = value.schemaVersion === 'ati-figure-presentation/1';
  const knownIds = [...new Set([...(scene.labelIds ?? []), ...scene.labels.map(label => label.id)])];
  empty.lockedLabels = knownIds.filter(id => Array.isArray(value.lockedLabels) && value.lockedLabels.includes(id));
  empty.lengthArcs = scene.labels.filter(label => label.kind === 'length' && Array.isArray(value.lengthArcs) && value.lengthArcs.includes(label.id)).map(label => label.id);
  const offsets = object(value.labelOffsets) ? value.labelOffsets : {};
  for (const label of scene.labels) {
    // Iterating known IDs prevents prototype and arbitrary label injection.
    if (!Object.prototype.hasOwnProperty.call(offsets, label.id) || !object(offsets[label.id])) continue;
    const raw = offsets[label.id] as Record<string, unknown>;
    const moved = clampBox({ ...label.box,
      x: label.box.x + clamp(finite(raw.dx, 0), -frame.w, frame.w),
      y: label.box.y + clamp(finite(raw.dy, 0), -frame.h, frame.h) }, frame);
    const dx = round(moved.x - label.box.x), dy = round(moved.y - label.box.y);
    if (dx || dy) empty.labelOffsets[label.id] = { dx, dy };
  }
  for (const id of knownIds) {
    if (scene.labels.some(label => label.id === id) || !Object.prototype.hasOwnProperty.call(offsets, id) || !object(offsets[id])) continue;
    const raw = offsets[id] as Record<string, unknown>;
    const dx = round(clamp(finite(raw.dx, 0), -frame.w, frame.w)), dy = round(clamp(finite(raw.dy, 0), -frame.h, frame.h));
    if (dx || dy) empty.labelOffsets[id] = { dx, dy };
  }
  const ids = new Set<string>();
  for (const item of (Array.isArray(value.annotations) ? value.annotations.slice(0, 24) : [])) {
    if (!object(item) || typeof item.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(item.id) || ids.has(item.id)
      || ['__proto__', 'prototype', 'constructor'].includes(item.id) || typeof item.text !== 'string') continue;
    // Strip invisible controls (including bidi overrides) and keep single-line input as literal text.
    const text = [...item.text.slice(0, 1000).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, 120).join('');
    if (!text) continue;
    const size = round(clamp(finite(item.size, 15), 10, 32));
    const notation = legacy || item.notation === 'plain' ? 'plain' : 'math';
    const bold = !legacy && item.bold === true, background = !legacy && item.background === true, locked = !legacy && item.locked === true;
    const color = !legacy && (item.color === 'red' || item.color === 'blue' || item.color === 'green') ? item.color : 'ink';
    const layout = annotationLayout(text, size, frame, notation, bold);
    const x = clamp(finite(item.x, frame.x + frame.w / 2), frame.x + layout.width / 2, frame.x + frame.w - layout.width / 2);
    const y = clamp(finite(item.y, frame.y + frame.h / 2), frame.y + layout.height / 2, frame.y + frame.h - layout.height / 2);
    empty.annotations.push({ id: item.id, text, x, y, size, notation, bold, color, background, locked }); ids.add(item.id);
  }
  return empty;
}

/** A stale presentation is discarded, never carried onto a different mathematical source. */
export function readFigurePresentation(value: unknown, figure: unknown, scene: FigureScene): FigurePresentation {
  try { return normalize(value, figureSourceKey(figure), scene); }
  catch { return emptyFigurePresentation(figure); }
}

/** Two cubic halves meet at the label centre. All control points stay in the viewBox, including after a drag. */
export function lengthArcStroke(id: string, anchor: LengthAnchor, box: Box, frame: Box): SceneStroke {
  const { a, b, normal } = anchor, centre = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
  const distance = Math.hypot(b.x - a.x, b.y - a.y) || 1, u = { x: (b.x - a.x) / distance, y: (b.y - a.y) / distance };
  const margin = Math.min(Math.abs(u.x) > 1e-6 ? Math.min(centre.x - frame.x, frame.x + frame.w - centre.x) / Math.abs(u.x) : Infinity,
    Math.abs(u.y) > 1e-6 ? Math.min(centre.y - frame.y, frame.y + frame.h - centre.y) / Math.abs(u.y) : Infinity);
  const tangent = Math.max(0, Math.min(distance / 6, margin));
  const left = { x: centre.x - u.x * tangent, y: centre.y - u.y * tangent }, right = { x: centre.x + u.x * tangent, y: centre.y + u.y * tangent };
  const height = (centre.x - (a.x + b.x) / 2) * normal.x + (centre.y - (a.y + b.y) / 2) * normal.y;
  const lift = (point: { x: number; y: number }) => ({ x: clamp(point.x + normal.x * height * .7, frame.x, frame.x + frame.w), y: clamp(point.y + normal.y * height * .7, frame.y, frame.y + frame.h) });
  const cubic = (p: typeof a, q: typeof a, r: typeof a, s: typeof a, t: number) => {
    const v = 1 - t;
    return { x: v*v*v*p.x + 3*v*v*t*q.x + 3*v*t*t*r.x + t*t*t*s.x, y: v*v*v*p.y + 3*v*v*t*q.y + 3*v*t*t*r.y + t*t*t*s.y };
  };
  const points = Array.from({ length: 121 }, (_, i) => i <= 60 ? cubic(a, lift(a), left, centre, i / 60) : cubic(centre, right, lift(b), b, (i - 60) / 60));
  const gap = { x: box.x - 3, y: box.y - 3, w: box.w + 6, h: box.h + 6 };
  const hitsGap = (p: typeof a, q: typeof a) => {
    let lo = 0, hi = 1;
    for (const [d, edge] of [[-(q.x-p.x), p.x-gap.x], [q.x-p.x, gap.x+gap.w-p.x], [-(q.y-p.y), p.y-gap.y], [q.y-p.y, gap.y+gap.h-p.y]]) {
      if (Math.abs(d) < 1e-9) { if (edge < 0) return false; }
      else if (d < 0) lo = Math.max(lo, edge / d); else hi = Math.min(hi, edge / d);
    }
    return lo <= hi;
  };
  const fmt = (p: typeof a) => `${round(p.x)} ${round(p.y)}`;
  let d = '', connected = false;
  for (let i = 1; i < points.length; i++) {
    const p = points[i - 1], q = points[i];
    if (hitsGap(p, q)) { connected = false; continue; }
    d += `${connected ? ' L' : `${d ? ' ' : ''}M${fmt(p)} L`}${fmt(q)}`; connected = true;
  }
  return { d, role: 'aux', dashed: true, clip: false, lengthArc: id };
}

export function applyFigurePresentation(scene: FigureScene, presentation: FigurePresentation): FigureScene {
  let safe: FigurePresentation;
  try { safe = normalize(presentation, object(presentation) && typeof presentation.sourceKey === 'string' ? presentation.sourceKey : '', scene); }
  catch { return scene; }
  const labels: SceneLabel[] = scene.labels.map(label => {
    const offset = safe.labelOffsets[label.id];
    const moved = offset ? { ...label, box: clampBox({ ...label.box, x: label.box.x + offset.dx, y: label.box.y + offset.dy }, scene.viewBox) } : label;
    const anchor = scene.lengths?.[label.id];
    if (!offset && anchor && safe.lengthArcs.includes(label.id)) {
      const mid = { x: (anchor.a.x + anchor.b.x) / 2, y: (anchor.a.y + anchor.b.y) / 2 };
      const centre = { x: moved.box.x + moved.box.w / 2, y: moved.box.y + moved.box.h / 2 };
      const h = (centre.x - mid.x) * anchor.normal.x + (centre.y - mid.y) * anchor.normal.y;
      if (h < 0) return { ...moved, box: clampBox({ ...moved.box, x: moved.box.x - 2*h*anchor.normal.x, y: moved.box.y - 2*h*anchor.normal.y }, scene.viewBox) };
    }
    return moved;
  });
  const arcs = labels.flatMap(label => safe.lengthArcs.includes(label.id) && scene.lengths?.[label.id]
    ? [lengthArcStroke(label.id, scene.lengths[label.id], label.box, scene.viewBox)] : []);
  for (const item of safe.annotations) {
    const layout = annotationLayout(item.text, item.size, scene.viewBox, item.notation, item.bold);
    layout.lines.forEach((runs, index) => {
      const w = runsWidth(runs, layout.size) * layout.weight;
      labels.push({ id: index ? `annotation:${item.id}:${index}` : `annotation:${item.id}`, kind: 'text', runs, size: layout.size, bold: item.bold, color: item.color, background: item.background,
        box: { x: item.x - w / 2, y: item.y - layout.height / 2 + index * layout.lineHeight, w, h: layout.lineHeight } });
    });
  }
  // These warnings describe the presentation, not the gate's original automatic placement.
  const overlaps: FigureScene['overlaps'] = [];
  for (let i = 0; i < labels.length; i++) for (let j = i + 1; j < labels.length; j++) {
    const a = labels[i].box, b = labels[j].box;
    const area = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x))
      * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    if (area > 12) overlaps.push([labels[i].id, labels[j].id]);
  }
  return { ...scene, strokes: arcs.length ? [...scene.strokes, ...arcs] : scene.strokes, labels, overlaps, crossings: scene.crossings.filter(id => !safe.labelOffsets[id]) };
}

/** Only an accepted edit supplies this mapping. Unrelated/stale presentations still fail closed in readFigurePresentation. */
export function rebindFigurePresentation(value: FigurePresentation, figure: unknown, scene: FigureScene, labelMap: Record<string, string>): FigurePresentation {
  const remap = (ids: string[]) => ids.flatMap(id => Object.prototype.hasOwnProperty.call(labelMap, id) ? [labelMap[id]] : []);
  return readFigurePresentation({ ...value, sourceKey: figureSourceKey(figure),
    labelOffsets: Object.fromEntries(Object.entries(value.labelOffsets).flatMap(([id, offset]) => Object.prototype.hasOwnProperty.call(labelMap, id) ? [[labelMap[id], offset]] : [])),
    lockedLabels: remap(value.lockedLabels), lengthArcs: remap(value.lengthArcs),
  }, figure, scene);
}
