/**
 * Combined JSON + LaTeX escape recovery ported from Atimath (`wrongNoteAiContract.ts`)
 * and H-STEPS (`repairJSON`), hardened against Fable 5.2 audit findings M5, M6, M11, M12:
 * - Single shared whole-word Set of KaTeX commands colliding with JSON escapes (\b, \f, \n, \r, \t)
 * - State-machine trailing-comma cleanup ONLY outside strings (preserves `$x=3\text{, }y=2$` and `1{,}000`)
 * - Post-parse control-char sweep detecting silent `\b`/`\f` corruption on raw JSON.parse
 */

const VALID_JSON_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't', 'u']);

/**
 * Every KaTeX/LaTeX control word starting with b, f, n, r, or t that would otherwise
 * be misinterpreted by JSON.parse as \b (backspace), \f (formfeed), \n (newline), \r (CR), or \t (tab).
 * Matched as a WHOLE identifier (`/^[A-Za-z]+/`), so `\nexample` is NOT misclassified as a LaTeX command.
 */
export const LATEX_COLLISION_WORDS = new Set([
  // b* (JSON \b = backspace)
  'backslash', 'bar', 'because', 'begin', 'beta', 'bf', 'big', 'Big', 'bigcirc', 'bigg', 'Bigg',
  'bigl', 'Bigl', 'biggl', 'Biggl', 'bigr', 'Bigr', 'biggr', 'Biggr', 'bigtriangleup',
  'bigm', 'Bigm', 'bigcap', 'bigcup', 'bigodot', 'bigoplus', 'bigotimes', 'bigvee', 'bigwedge',
  'binom', 'blacksquare', 'bm', 'bmod', 'bold', 'boldsymbol', 'bot', 'bowtie', 'box', 'boxed', 'bullet',
  // f* (JSON \f = formfeed)
  'fbox', 'flat', 'forall', 'frac', 'frak', 'frown',
  // n* (JSON \n = newline)
  'nabla', 'natural', 'ncong', 'ne', 'nearrow', 'neg', 'neq', 'newline', 'nexists',
  'ngeq', 'ngtr', 'ni', 'nleq', 'nless', 'nmid', 'not', 'notin', 'nparallel', 'nsim', 'nsubseteq', 'nsupseteq',
  'nu', 'nwarrow',
  // r* (JSON \r = carriage return)
  'rad', 'rangle', 'rceil', 'Re', 'rfloor', 'rho', 'right', 'rightarrow', 'Rightarrow',
  'rightharpoondown', 'rightharpoonup', 'rightleftharpoons', 'rm', 'rtimes', 'rvert',
  // t* (JSON \t = tab)
  'tag', 'tan', 'tanh', 'tau', 'tbinom', 'text', 'textbf', 'textcolor', 'textit', 'textrm', 'textsf', 'texttt',
  'textstyle', 'tfrac', 'therefore', 'theta', 'Theta', 'tilde', 'times', 'tiny', 'to', 'top',
  'triangle', 'triangledown', 'triangleleft', 'triangleright', 'triangleq',
]);

function readAsciiWord(src: string, offset: number): string {
  const m = /^[A-Za-z]+/.exec(src.slice(offset));
  return m ? m[0] : '';
}

function hasUnescapedLatexCollision(raw: string): boolean {
  let inString = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (!inString) {
      if (ch === '"') inString = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = false;
      i += 1;
      continue;
    }
    if (ch === '\\') {
      const next = raw[i + 1];
      if (next === '\\') {
        i += 2;
        continue;
      }
      if (next && 'bfnrt'.includes(next)) {
        const word = readAsciiWord(raw, i + 1);
        if (LATEX_COLLISION_WORDS.has(word)) return true;
      }
      i += 2;
      continue;
    }
    i += 1;
  }
  return false;
}

function hasSilentControlCorruption(val: unknown): boolean {
  if (typeof val === 'string') {
    // U+0008 (backspace) and U+000C (formfeed) never occur legitimately in math/Korean JSON output
    return /[\u0008\u000c]/.test(val);
  }
  if (Array.isArray(val)) return val.some(hasSilentControlCorruption);
  if (val && typeof val === 'object') {
    return Object.values(val as Record<string, unknown>).some(hasSilentControlCorruption);
  }
  return false;
}

export function repairRawJsonLatexEscapes(raw: string): string {
  let out = '';
  let inString = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (!inString) {
      if (ch === '"') {
        inString = true;
        out += ch;
        i += 1;
        continue;
      }
      // Remove trailing commas ONLY outside JSON strings before `}` or `]`
      if (ch === '}' || ch === ']') {
        out = out.replace(/,\s*$/, '');
      }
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
      // \b and \f followed by ASCII letters are always LaTeX commands, never backspace/formfeed
      if ((next === 'b' || next === 'f') && /[A-Za-z]/.test(raw[i + 2] ?? '')) {
        out += '\\\\' + next;
        i += 2;
        continue;
      }
      // Whole-word check against all KaTeX commands starting with b/f/n/r/t
      if ('bfnrt'.includes(next)) {
        const word = readAsciiWord(raw, i + 1);
        if (LATEX_COLLISION_WORDS.has(word)) {
          out += '\\\\' + next;
          i += 2;
          continue;
        }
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
  return out;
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

  if (hasUnescapedLatexCollision(slice)) {
    try {
      return JSON.parse(repairRawJsonLatexEscapes(slice)) as T;
    } catch {
      // fall through
    }
  }

  try {
    const parsed = JSON.parse(slice) as T;
    if (hasSilentControlCorruption(parsed)) {
      const repaired = JSON.parse(repairRawJsonLatexEscapes(slice)) as T;
      if (hasSilentControlCorruption(repaired)) {
        throw new Error('LaTeX 이스케이프 복구 후에도 제어 문자가 남아 있습니다.');
      }
      return repaired;
    }
    return parsed;
  } catch {
    return JSON.parse(repairRawJsonLatexEscapes(slice)) as T;
  }
}
