/**
 * Combined JSON + LaTeX escape recovery ported from Atimath (`wrongNoteAiContract.ts`)
 * and H-STEPS (`repairJSON`), ensuring `\times`, `\frac`, `\sqrt`, `\right`, etc.
 * survive JSON.parse without silent corruption (e.g. `\t` becoming tab inside `\times`).
 */

const VALID_JSON_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't', 'u']);
const LATEX_DOUBLE_COLLISION = /^(?:times|tau|theta|triangle|tan|text|textrm|textbf|frac|forall|flat|beta|binom|bar|big|bigl|bigr|bmod|neq|ne|nu|nabla|not|neg|nless|ngtr|right|rightarrow|rho|rangle|rceil|rfloor|rad|sqrt|sin|sum|subset)/;

export function repairRawJsonLatexEscapes(raw: string): string {
  let out = '';
  let inString = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = false;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '\n') {
      out += '\\n';
      i += 1;
      continue;
    }
    if (ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '\t') {
      out += '\\t';
      i += 1;
      continue;
    }
    if (ch === '\\') {
      const next = raw[i + 1];
      if (next === undefined) {
        out += '\\\\';
        i += 1;
        continue;
      }
      if (next === '\\') {
        out += '\\\\';
        i += 2;
        continue;
      }
      // Detect unescaped LaTeX command starting with t/f/b/n/r (e.g. \times, \frac, \beta, \neq, \right)
      const rest = raw.slice(i + 1);
      if (LATEX_DOUBLE_COLLISION.test(rest)) {
        out += '\\\\' + next;
        i += 2;
        continue;
      }
      if (!VALID_JSON_ESCAPES.has(next)) {
        out += '\\\\' + next;
        i += 2;
        continue;
      }
      if (next === 'u' && !/^[0-9a-fA-F]{4}/.test(raw.slice(i + 2, i + 6))) {
        out += '\\\\u';
        i += 2;
        continue;
      }
      out += '\\' + next;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

export function extractAndParseJson<T = Record<string, unknown>>(text: string): T {
  const cleaned = String(text || '')
    .replace(/```json\s*/gi, '')
    .replace(/```/g, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error('AI 응답에서 JSON 객체를 찾지 못했습니다.');
  }
  const slice = cleaned.slice(start, end + 1);
  // Always try repaired LaTeX escapes first if `\times` / `\frac` / `\neq` / `\right` / `\beta` appear unescaped,
  // because standard JSON.parse would silently turn `\times` into `<TAB>imes`!
  const hasRawLatexCollision = /(?<!\\)\\(?:times|frac|beta|neq|ne\b|right|theta|tau|tan|text|triangle|binom|bar|rho|rangle)/.test(slice);
  if (hasRawLatexCollision) {
    try {
      return JSON.parse(repairRawJsonLatexEscapes(slice)) as T;
    } catch {
      // fall through
    }
  }
  try {
    return JSON.parse(slice) as T;
  } catch {
    return JSON.parse(repairRawJsonLatexEscapes(slice)) as T;
  }
}
