/** Display selection operations share one box model with annotation wrapping, guide arcs and position locks. */
import type { Box, FigureScene } from './layout.ts';
import { applyFigurePresentation, type FigurePresentation } from './presentation.ts';
export type FigureSelection = { kind: 'label' | 'annotation'; id: string };
export type FigureAlignment = 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom';
export const selectionKey = (item: FigureSelection) => `${item.kind}:${item.id}`;
/** Use actual screen hit boxes (including CSS minimum sizes), independent of DOM stacking order. */
export function nearestFigureSelection(handles: readonly { selection: FigureSelection; box: Box }[], point: { x: number; y: number }): FigureSelection | null {
  let nearest: FigureSelection | null = null, distance = Infinity;
  for (const { selection, box } of handles) {
    if (point.x < box.x || point.x > box.x + box.w || point.y < box.y || point.y > box.y + box.h) continue;
    const next = (point.x - box.x - box.w / 2) ** 2 + (point.y - box.y - box.h / 2) ** 2;
    if (next < distance) { nearest = selection; distance = next; }
  }
  return nearest;
}
export const selectionLocked = (value: FigurePresentation, item: FigureSelection) => item.kind === 'label'
  ? value.lockedLabels.includes(item.id) : value.annotations.some(note => note.id === item.id && note.locked);
export function figureSelectionHandles(scene: FigureScene, value: FigurePresentation) {
  const display = applyFigurePresentation(scene, value), originals = new Set(scene.labels.map(item => item.id));
  return [
    ...display.labels.filter(item => originals.has(item.id)).map(item => ({ selection: { kind: 'label' as const, id: item.id }, box: item.box, text: item.runs.map(run => run.text).join('') })),
    ...value.annotations.flatMap(item => {
      const lines = display.labels.filter(line => line.id === `annotation:${item.id}` || line.id.startsWith(`annotation:${item.id}:`));
      if (!lines.length) return [];
      const x = Math.min(...lines.map(line => line.box.x)), y = Math.min(...lines.map(line => line.box.y));
      return [{ selection: { kind: 'annotation' as const, id: item.id }, text: item.text, box: { x, y,
        w: Math.max(...lines.map(line => line.box.x + line.box.w)) - x, h: Math.max(...lines.map(line => line.box.y + line.box.h)) - y } }];
    }),
  ];
}
function translate(value: FigurePresentation, moves: Map<string, { dx: number; dy: number }>): FigurePresentation {
  const labelOffsets = { ...value.labelOffsets };
  for (const [key, delta] of moves) if (key.startsWith('label:')) {
    const id = key.slice(6), old = labelOffsets[id] ?? { dx: 0, dy: 0 };
    labelOffsets[id] = { dx: old.dx + delta.dx, dy: old.dy + delta.dy };
  }
  return { ...value, labelOffsets, annotations: value.annotations.map(note => {
    const delta = moves.get(`annotation:${note.id}`);
    return delta ? { ...note, x: note.x + delta.dx, y: note.y + delta.dy } : note;
  }) };
}
export function moveFigureSelection(scene: FigureScene, value: FigurePresentation, selection: FigureSelection[], dx: number, dy: number): FigurePresentation {
  const keys = new Set(selection.map(selectionKey));
  const movable = figureSelectionHandles(scene, value).filter(handle => keys.has(selectionKey(handle.selection)) && !selectionLocked(value, handle.selection));
  if (!movable.length || !Number.isFinite(dx) || !Number.isFinite(dy)) return value;
  // Clamp the common delta, so a group reaches an edge without losing relative spacing.
  const f = scene.viewBox;
  dx = Math.max(...movable.map(({ box }) => f.x - box.x), Math.min(dx, ...movable.map(({ box }) => f.x + f.w - box.x - box.w)));
  dy = Math.max(...movable.map(({ box }) => f.y - box.y), Math.min(dy, ...movable.map(({ box }) => f.y + f.h - box.y - box.h)));
  return translate(value, new Map(movable.map(handle => [selectionKey(handle.selection), { dx, dy }])));
}
export function alignFigureSelection(scene: FigureScene, value: FigurePresentation, selection: FigureSelection[], alignment: FigureAlignment): FigurePresentation {
  const keys = new Set(selection.map(selectionKey)), handles = figureSelectionHandles(scene, value).filter(handle => keys.has(selectionKey(handle.selection)));
  if (handles.length < 2) return value;
  const left = Math.min(...handles.map(h => h.box.x)), right = Math.max(...handles.map(h => h.box.x + h.box.w));
  const top = Math.min(...handles.map(h => h.box.y)), bottom = Math.max(...handles.map(h => h.box.y + h.box.h));
  const horizontal = ['left', 'center', 'right'].includes(alignment);
  const edge = (box: Box) => alignment === 'left' ? box.x : alignment === 'center' ? box.x + box.w / 2 : alignment === 'right' ? box.x + box.w
    : alignment === 'top' ? box.y : alignment === 'middle' ? box.y + box.h / 2 : box.y + box.h;
  const target = { left, center: (left + right) / 2, right, top, middle: (top + bottom) / 2, bottom }[alignment];
  return translate(value, new Map(handles.filter(handle => !selectionLocked(value, handle.selection)).map(handle => {
    const delta = target - edge(handle.box);
    return [selectionKey(handle.selection), { dx: horizontal ? delta : 0, dy: horizontal ? 0 : delta }];
  })));
}
