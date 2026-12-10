/** Checked author edits. No DOM, new spec schema, or changes to the gate's mathematical rules. */
import { gateFigure } from './gate.ts';
import { parseFigureSpec, type FigureItem, type FigureSpec } from './spec.ts';
import type { FigureScene } from './layout.ts';

export type FigureEditCommand =
  | { type: 'label'; id: string; text: string }
  | { type: 'add'; item: FigureItem }
  | { type: 'remove'; index: number };
const TEXT_ITEMS = new Set(['angle', 'length', 'text', 'line', 'hline', 'vline', 'vguide', 'hguide']);
export const FIGURE_ITEM_NAMES = {
  length: '길이 글자', ticks: '같은 길이 표시', angle: '각 표시', 'right-angle': '직각 표시', parallel: '평행 표시',
  segment: '점선 선분', text: '점 옆 글자', line: '직선 이름', hline: '가로 기준선', vline: '세로 기준선', vguide: '세로 안내선', hguide: '가로 안내선',
} as const;
export const FIGURE_TEXT_SYMBOLS = ['²', '³', '^', '_', '√', '°', '∠', '△', 'π', 'θ', '≠', '≤', '≥', '⊥', '∥', '×', '÷', '·', '□', '′'];
export function isFigureDecoration(item: FigureItem): boolean {
  return ['length', 'ticks', 'angle', 'right-angle', 'parallel', 'text'].includes(item.type)
    || (item.type === 'segment' && item.style === 'dashed');
}
/** Include hidden labels so a teacher can restore them without undoing unrelated edits. */
export function editableFigureLabels(spec: FigureSpec): Array<{ id: string; text: string; name: string }> {
  return [
    ...spec.points.map(p => ({ id: `point:${p.name}`, text: p.label, name: `점 ${p.name}` })),
    ...spec.functions.map(f => ({ id: `curve:${f.name}`, text: f.label, name: `함수 ${f.name}` })),
    ...spec.items.flatMap((item, i) => TEXT_ITEMS.has(item.type) ? [{ id: `${item.type}:${i}`, text: item.text, name: `${FIGURE_ITEM_NAMES[item.type as keyof typeof FIGURE_ITEM_NAMES]} ${item.refs.join('·') || i + 1}` }] : []),
  ];
}
export type FigureEditResult = { ok: true; spec: FigureSpec; scene: FigureScene; labelMap: Record<string, string>; warnings: string[] }
  | { ok: false; errors: string[] };
export function editFigure(source: unknown, command: FigureEditCommand): FigureEditResult {
  try {
    const original = gateFigure(source);
    if (!original.ok) return original;
    const spec = parseFigureSpec(source);
    let removed = -1;
    if (command.type === 'label') {
      const label = editableFigureLabels(spec).find(label => label.id === command.id);
      if (!label) return { ok: false, errors: ['이 라벨의 글자는 편집할 수 없습니다.'] };
      const point = spec.points.find(p => `point:${p.name}` === command.id);
      const fn = spec.functions.find(f => `curve:${f.name}` === command.id);
      if (point) point.label = command.text;
      else if (fn) fn.label = command.text;
      else {
        const index = Number(command.id.slice(command.id.lastIndexOf(':') + 1));
        if (spec.items[index].type === 'length' && !command.text.trim()) removed = index;
        else spec.items[index].text = command.text;
      }
    } else if (command.type === 'add') {
      if (!isFigureDecoration(command.item)) return { ok: false, errors: ['꾸미기 요소와 점선 선분만 추가할 수 있습니다.'] };
      spec.items.push(command.item);
    } else if (command.type === 'remove') {
      if (!Number.isInteger(command.index) || !spec.items[command.index] || !isFigureDecoration(spec.items[command.index]))
        return { ok: false, errors: ['이 요소는 도형의 뼈대이므로 삭제할 수 없습니다.'] };
      removed = command.index;
    } else return { ok: false, errors: ['편집 명령을 확인하세요.'] };
    if (removed >= 0) spec.items.splice(removed, 1);
    const parsed = parseFigureSpec(spec), checked = gateFigure(parsed);
    if (!checked.ok) return checked;
    const labelMap: Record<string, string> = {};
    for (const label of [...original.scene.labels, ...editableFigureLabels(original.spec)]) {
      const match = /^([a-z-]+):(\d+)$/.exec(label.id);
      if (match && removed >= 0 && original.spec.items[Number(match[2])]?.type === match[1]) {
        const index = Number(match[2]);
        if (index === removed) continue;
        labelMap[label.id] = `${match[1]}:${index > removed ? index - 1 : index}`;
      } else labelMap[label.id] = label.id;
    }
    // Preserve the parsed source (including geometry axes) rather than writing gate normalizations into the document.
    return { ok: true, spec: parsed, scene: checked.scene, labelMap, warnings: checked.warnings };
  } catch (cause) {
    return { ok: false, errors: [cause instanceof Error && /[가-힣]/.test(cause.message) ? cause.message : '그림 편집을 확인하지 못했습니다.'] };
  }
}
