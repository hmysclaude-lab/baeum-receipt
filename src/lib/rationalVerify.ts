/**
 * Zero-dependency Exact BigInt Rational Arithmetic Evaluator & Verifier.
 * Safe in strict `script-src 'self'` CSP, Cloudflare Workers (`workerd`), and Safari <16.4 (no lookbehind).
 */
export type Rational = [bigint, bigint];

function gcdBig(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

export function makeRational(num: bigint, den: bigint): Rational {
  if (den === 0n) throw new Error('division by zero');
  if (num === 0n) return [0n, 1n];
  const sign = den < 0n ? -1n : 1n;
  const k = gcdBig(num, den);
  return [(num * sign) / k, (den * sign) / k];
}

export function rationalEquals(a: Rational, b: Rational): boolean {
  return a[0] * b[1] === b[0] * a[1];
}

export function rationalToNumber(r: Rational): number {
  return Number(r[0]) / Number(r[1]);
}

export function formatRational(r: Rational): string {
  if (r[1] === 1n) return r[0].toString();
  const dec = Number(r[0]) / Number(r[1]);
  const niceDec = Number.isFinite(dec) ? Number(dec.toFixed(6)) : null;
  return niceDec !== null && String(niceDec).length <= 8
    ? `${r[0]}/${r[1]} (${niceDec})`
    : `${r[0]}/${r[1]}`;
}

/**
 * Recursive-descent BigInt rational expression evaluator (zero eval / zero Function).
 * Supports `+`, `-`, `*`, `/`, unary `+`/`-`, parentheses, integers, decimals, `×`, `·`, `÷`, `−`.
 */
export function evalRational(src: string): Rational | null {
  const s = String(src || '')
    .replace(/\s+/g, '')
    .replace(/[×·]/g, '*')
    .replace(/÷/g, '/')
    .replace(/[−–—]/g, '-');
  if (!s || s.length > 200) return null;
  let i = 0;

  const parseAtom = (): Rational => {
    if (s[i] === '+') {
      i += 1;
      return parseAtom();
    }
    if (s[i] === '-') {
      i += 1;
      const [n, d] = parseAtom();
      return [-n, d];
    }
    if (s[i] === '(') {
      i += 1;
      const v = parseSum();
      if (s[i] !== ')') throw new Error('missing )');
      i += 1;
      return v;
    }
    const m = /^\d+(?:\.\d+)?/.exec(s.slice(i));
    if (!m) throw new Error('expected number');
    i += m[0].length;
    const [w, f = ''] = m[0].split('.');
    return makeRational(BigInt(w + f), 10n ** BigInt(f.length));
  };

  const parseProd = (): Rational => {
    let a = parseAtom();
    while (s[i] === '*' || s[i] === '/') {
      const op = s[i];
      i += 1;
      const b = parseAtom();
      a = op === '*' ? makeRational(a[0] * b[0], a[1] * b[1]) : makeRational(a[0] * b[1], a[1] * b[0]);
    }
    return a;
  };

  const parseSum = (): Rational => {
    let a = parseProd();
    while (s[i] === '+' || s[i] === '-') {
      const op = s[i];
      i += 1;
      const b = parseProd();
      const num = a[0] * b[1] + (op === '+' ? 1n : -1n) * b[0] * a[1];
      a = makeRational(num, a[1] * b[1]);
    }
    return a;
  };

  try {
    const val = parseSum();
    return i === s.length ? val : null;
  } catch {
    return null;
  }
}

export interface ParsedRationalAnswer {
  value: Rational;
  decimalPlaces: number | null;
}

/**
 * Parses a canonical math answer into an exact BigInt rational.
 * Handles `−3`, `\dfrac{3}{2}`, `\tfrac{3}{2}`, `$2\frac{3}{4}$`, `3과 1/2`, `3와 1/2`,
 * assignment prefixes (`x = 4`), and trailing units (`4 cm`, `60^\circ`, `12개`).
 */
export function parseRationalAnswer(text: string): ParsedRationalAnswer | null {
  let s = String(text || '').trim();
  if (!s) return null;

  s = s
    .replace(/\$/g, '')
    .replace(/[−–—]/g, '-')
    .replace(/\\(?:d|t)frac/g, '\\frac')
    .replace(/\\(?:mathrm|text|textrm|operatorname)\s*\{([^}]*)\}/g, '$1')
    .replace(/\\(?:,|;|!|:|quad|qquad|left|right)/g, '')
    .replace(/\^\s*\{?\\circ\}?/g, '')
    .trim();

  if (/^[a-zA-Z가-힣]+\s*[:=]\s*/.test(s) && s.split(/[:=]/).length === 2) {
    s = s.replace(/^[a-zA-Z가-힣]+\s*[:=]\s*/, '').trim();
  }

  s = s
    .replace(
      /\s*(?:cm\^2|m\^2|km\^2|mm\^2|cm\^3|m\^3|cm|mm|km|m|kg|g|mL|L|㎠|㎝|㎡|°|%|개|명|원|점|도|초|분|시간|배|권|자루|송이|마리|살|쪽|번)$/iu,
      '',
    )
    .trim();

  while (/(\d),(\d{3})(?!\d)/.test(s)) {
    s = s.replace(/(\d),(\d{3})(?!\d)/g, '$1$2');
  }

  const mixedLatex = /^(-?)\s*(\d+)\s*\\frac\s*\{(\d+)\}\s*\{(\d+)\}$/.exec(s);
  if (mixedLatex) {
    try {
      const sign = mixedLatex[1] ? -1n : 1n;
      const w = BigInt(mixedLatex[2]);
      const n = BigInt(mixedLatex[3]);
      const d = BigInt(mixedLatex[4]);
      return { value: makeRational(sign * (w * d + n), d), decimalPlaces: null };
    } catch {
      return null;
    }
  }

  const koreanMixed = /^(-?)\s*(\d+)\s*[와과]\s*(?:\\frac\s*\{(\d+)\}\s*\{(\d+)\}|(\d+)\s*\/\s*(\d+))$/.exec(s);
  if (koreanMixed) {
    try {
      const sign = koreanMixed[1] ? -1n : 1n;
      const w = BigInt(koreanMixed[2]);
      const n = BigInt(koreanMixed[3] || koreanMixed[5]);
      const d = BigInt(koreanMixed[4] || koreanMixed[6]);
      return { value: makeRational(sign * (w * d + n), d), decimalPlaces: null };
    } catch {
      return null;
    }
  }

  const pureLatexFrac = /^(-?)\s*\\frac\s*\{\s*(-?\d+(?:\.\d+)?)\s*\}\s*\{\s*(-?\d+(?:\.\d+)?)\s*\}$/.exec(s);
  if (pureLatexFrac) {
    const sign = pureLatexFrac[1] ? '-' : '';
    const v = evalRational(`${sign}(${pureLatexFrac[2]})/(${pureLatexFrac[3]})`);
    return v ? { value: v, decimalPlaces: null } : null;
  }

  const plainFrac = /^(-?\d+(?:\.\d+)?)\s*\/\s*(-?\d+(?:\.\d+)?)$/.exec(s);
  if (plainFrac) {
    const v = evalRational(`(${plainFrac[1]})/(${plainFrac[2]})`);
    return v ? { value: v, decimalPlaces: null } : null;
  }

  const plainNum = /^(-?\d+)(?:\.(\d+))?$/.exec(s);
  if (plainNum) {
    const dec = plainNum[2] || '';
    const v = evalRational(s);
    return v ? { value: v, decimalPlaces: dec.length > 0 ? dec.length : null } : null;
  }

  return null;
}

export function parseNumericAnswer(text: string): number | null {
  const parsed = parseRationalAnswer(text);
  return parsed ? rationalToNumber(parsed.value) : null;
}

export type CalculationCheckStatus = 'none' | 'match' | 'mismatch' | 'unverifiable';

export interface CalculationCheckResult {
  status: CalculationCheckStatus;
  warning: string;
}

const HALF_UP_RE = /반올림|어림|소수\s*(?:첫째|둘째|셋째|넷째|[0-9]+째)\s*자리/;
const FLOOR_TRUNC_RE = /버림/;
const CEIL_UP_RE = /(?:^|[^반])올림(?!픽)/;

function roundRationalToScale(r: Rational, places: number, mode: 'half-up' | 'trunc' | 'ceil'): Rational {
  const scale = 10n ** BigInt(places);
  const sign = r[0] < 0n ? -1n : 1n;
  const absNum = r[0] < 0n ? -r[0] : r[0];
  const scaled = absNum * scale;
  const q = scaled / r[1];
  const rem = scaled % r[1];
  let rounded = q;
  if (mode === 'half-up' && rem * 2n >= r[1]) rounded = q + 1n;
  else if (mode === 'ceil' && rem > 0n) rounded = q + 1n;
  return makeRational(sign * rounded, scale);
}

export function verifyCalculationDetailed(
  checkExpr: string | undefined,
  canonicalAnswer: string,
  promptText?: string,
): CalculationCheckResult {
  const expr = String(checkExpr || '').trim();
  if (!expr) return { status: 'none', warning: '' };

  const computed = evalRational(expr);
  if (!computed) {
    return {
      status: 'unverifiable',
      warning: `검산식 자동 계산 불가("${expr}"): 교사 확인이 필요합니다.`,
    };
  }

  const parsedAns = parseRationalAnswer(canonicalAnswer);
  if (!parsedAns) {
    return {
      status: 'unverifiable',
      warning: `정답 형식 자동 검산 불가("${canonicalAnswer}"): 교사 확인이 필요합니다.`,
    };
  }

  if (rationalEquals(computed, parsedAns.value)) {
    return { status: 'match', warning: '' };
  }

  if (parsedAns.decimalPlaces !== null && promptText) {
    const mode: 'half-up' | 'trunc' | 'ceil' | null = FLOOR_TRUNC_RE.test(promptText)
      ? 'trunc'
      : CEIL_UP_RE.test(promptText)
        ? 'ceil'
        : HALF_UP_RE.test(promptText)
          ? 'half-up'
          : null;
    if (mode) {
      const rounded = roundRationalToScale(computed, parsedAns.decimalPlaces, mode);
      if (rationalEquals(rounded, parsedAns.value)) {
        return { status: 'match', warning: '' };
      }
    }
  }

  return {
    status: 'mismatch',
    warning: `정답 검산 경고: 계산식 값(${formatRational(computed)})과 제시된 정답(${canonicalAnswer})이 다릅니다. 교사 확인이 필요합니다.`,
  };
}

export function verifyCalculationExpr(
  checkExpr: string | undefined,
  canonicalAnswer: string,
  promptText?: string,
): string {
  return verifyCalculationDetailed(checkExpr, canonicalAnswer, promptText).warning;
}
