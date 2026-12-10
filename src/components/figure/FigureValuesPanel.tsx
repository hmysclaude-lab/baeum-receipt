import { useEffect, useMemo, useState } from 'react';
import type { FigureSpec } from '../../lib/figure/spec.ts';
import { figureValueFields, POINT_RULE_NAMES, type FigureValueChanges } from '../../lib/figure/values.ts';

/**
 * 「수치 바꾸기」 in the figure editor: the numbers a figure is drawn from and the labels that state them, changed
 * together and checked as one figure (src/lib/figure/values.ts). Used when a variant's numbers changed and its
 * figure must follow, or when AI could not draw it right.
 */
export function FigureValuesPanel({
  spec,
  busy,
  onApply,
}: {
  spec: FigureSpec;
  busy: boolean;
  /** Returns false when the figure did not pass the check (the dialog shows why). */
  onApply: (changes: FigureValueChanges) => boolean;
}) {
  const fields = useMemo(() => figureValueFields(spec), [spec]);
  const initial = useMemo(
    () => ({
      points: Object.fromEntries(fields.points.map((p) => [p.name, p.values.map(String)])),
      exprs: Object.fromEntries(fields.functions.map((f) => [f.name, f.expr])),
      labels: Object.fromEntries(fields.labels.map((l) => [l.id, l.text])),
    }),
    [fields],
  );
  const [form, setForm] = useState(initial);
  useEffect(() => setForm(initial), [initial]);

  const changes = (): FigureValueChanges | null => {
    const out: FigureValueChanges = {};
    for (const p of fields.points) {
      const typed = form.points[p.name] ?? [];
      const values = typed.map((v) => Number(String(v).replace(/−/g, '-').trim()));
      if (values.some((v) => !Number.isFinite(v))) return null;
      if (values.some((v, i) => v !== p.values[i])) (out.points ??= {})[p.name] = values;
    }
    for (const f of fields.functions) {
      const expr = (form.exprs[f.name] ?? '').trim();
      if (expr !== f.expr) (out.functions ??= {})[f.name] = { expr };
    }
    for (const l of fields.labels) {
      const text = form.labels[l.id] ?? '';
      if (text !== l.text) (out.labels ??= {})[l.id] = text;
    }
    return out;
  };
  const pending = changes();
  const dirty = pending !== null && Object.keys(pending).length > 0;

  return (
    <aside className="mini-figure-edit-settings figure-values" aria-label="그림 수치 바꾸기">
      <p className="mini-figure-edit-note">
        길이·각도·좌표를 바꿀 때는 점의 수와 그 값을 적은 글자를 함께 고친 뒤 「함께 적용」을 누르세요. 그림 검사를 통과해야 적용됩니다.
      </p>
      {fields.points.length > 0 && (
        <fieldset>
          <legend>점 위치</legend>
          {fields.points.map((p) => (
            <div key={p.name} className="figure-values-row">
              <span className="figure-values-name">
                점 {p.name} <small>({POINT_RULE_NAMES[p.rule]})</small>
              </span>
              {p.names.map((label, i) => (
                <label key={i}>
                  {label}
                  <input
                    inputMode="decimal"
                    aria-label={`점 ${p.name} ${label}`}
                    disabled={busy}
                    value={form.points[p.name]?.[i] ?? ''}
                    onChange={(e) =>
                      setForm((prev) => {
                        const values = [...(prev.points[p.name] ?? [])];
                        values[i] = e.target.value;
                        return { ...prev, points: { ...prev.points, [p.name]: values } };
                      })
                    }
                  />
                </label>
              ))}
            </div>
          ))}
        </fieldset>
      )}
      {fields.functions.length > 0 && (
        <fieldset>
          <legend>그래프 식</legend>
          {fields.functions.map((f) => (
            <label key={f.name} className="figure-values-row">
              <span className="figure-values-name">{f.name}(x) =</span>
              <input
                aria-label={`함수 ${f.name}의 식`}
                disabled={busy}
                value={form.exprs[f.name] ?? ''}
                onChange={(e) => setForm((prev) => ({ ...prev, exprs: { ...prev.exprs, [f.name]: e.target.value } }))}
              />
            </label>
          ))}
        </fieldset>
      )}
      {fields.labels.length > 0 && (
        <fieldset>
          <legend>글자</legend>
          {fields.labels.map((l) => (
            <label key={l.id} className="figure-values-row">
              <span className="figure-values-name">{l.name}</span>
              <input
                aria-label={`${l.name} 글자`}
                disabled={busy}
                maxLength={40}
                value={form.labels[l.id] ?? ''}
                onChange={(e) => setForm((prev) => ({ ...prev, labels: { ...prev.labels, [l.id]: e.target.value } }))}
              />
            </label>
          ))}
        </fieldset>
      )}
      {pending === null && <p role="alert" className="mini-figure-edit-error">점의 값은 숫자로 적어 주세요.</p>}
      <div className="figure-values-actions">
        <button type="button" disabled={busy || !dirty} onClick={() => pending && onApply(pending)}>
          함께 적용
        </button>
        <button type="button" disabled={busy || !dirty} onClick={() => setForm(initial)}>
          입력 되돌리기
        </button>
      </div>
    </aside>
  );
}
