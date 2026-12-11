/**
 * 배움잇다 only (not part of the figure files shared with ATIMATH): makes a figure a model wrote complete before
 * the gate reads it.
 *
 * The spec wants every key on every object. ATIMATH gets that from its provider's structured output; our AI calls
 * return free JSON, and models leave out what does not apply — a plane figure with no `axes` and no `functions`
 * (they are ignored for geometry), an item with no `values`. Found on a real run (2026-12-11): a correct right
 * triangle was refused for the missing axes, every time. Only what is absent is filled in, with the value the
 * spec itself prescribes for "nothing here"; nothing the model wrote is changed, and the gate still checks the
 * mathematics. A graph without axes is left alone: there is no honest default for its ranges.
 *
 * Superseded by `gateAiFigure` in ./normalize.ts, which repairs the other ways a model writes the same figure
 * (`{name, x, y}` points, numbers as text, LaTeX in labels, other spellings, a wrapper) and fits a graph's frame
 * from what it draws. This function is kept exactly as it was — callers that still use it see no change, and its
 * behaviour is the "before" that tests/figureNormalize.test.ts and the release checks measure against. New code
 * should call `gateAiFigure(raw)` instead of `gateFigure(completeFigureDraft(raw))`.
 */

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** ATIMATH's rule for geometry: "axes는 모두 0, 이름 \"\", equal=false, grid=false". */
const GEOMETRY_AXES = { xMin: 0, xMax: 0, yMin: 0, yMax: 0, xStep: 0, yStep: 0, xName: '', yName: '', equal: false, grid: false };

export function completeFigureDraft(raw: unknown): unknown {
  if (!isObject(raw)) return raw;
  const out: Record<string, unknown> = { ...raw };
  if (out.kind === 'geometry') {
    out.axes = isObject(out.axes) ? { ...GEOMETRY_AXES, ...out.axes } : { ...GEOMETRY_AXES };
  } else if (isObject(out.axes)) {
    // A graph states its ranges; only the optional switches and names get their usual values.
    out.axes = { xStep: 1, yStep: 1, xName: 'x', yName: 'y', equal: false, grid: false, ...out.axes };
  }
  for (const key of ['points', 'functions', 'items', 'checks'] as const) if (out[key] === undefined || out[key] === null) out[key] = [];
  if (Array.isArray(out.points)) {
    out.points = out.points.map((p) =>
      isObject(p) ? { refs: [], values: [], mark: 'none', label: typeof p.name === 'string' ? p.name : '', ...p } : p,
    );
  }
  if (Array.isArray(out.functions)) {
    out.functions = out.functions.map((f) => (isObject(f) ? { style: 'solid', label: '', ...f } : f));
  }
  if (Array.isArray(out.items)) {
    out.items = out.items.map((i) => (isObject(i) ? { refs: [], values: [], text: '', style: 'solid', ...i } : i));
  }
  if (Array.isArray(out.checks)) {
    out.checks = out.checks.map((c) => (isObject(c) ? { refs: [], values: [], ...c } : c));
  }
  return out;
}
