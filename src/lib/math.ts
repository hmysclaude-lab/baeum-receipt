import katex from 'katex';

export {
  evalRational,
  formatRational,
  makeRational,
  parseNumericAnswer,
  parseRationalAnswer,
  rationalEquals,
  rationalToNumber,
  verifyCalculationDetailed,
  verifyCalculationExpr,
  type CalculationCheckResult,
  type CalculationCheckStatus,
  type ParsedRationalAnswer,
  type Rational,
} from './rationalVerify.ts';

export interface MathSegment {
  kind: 'text' | 'inline' | 'display';
  content: string;
}

function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function looksLikeCurrencySpan(inner: string): boolean {
  const trimmed = inner.trim();
  if (!trimmed) return true;
  if (/^\s|\s$/.test(inner)) return true;
  if (/^\d+(?:[.,]\d+)?\s*[가-힣]/.test(trimmed) && !/[=+\-*/^_\\<>]/.test(trimmed)) {
    return true;
  }
  return false;
}

/**
 * Splits prose containing `$...$` or `$$...$$` into safe segments for KaTeX rendering.
 * Preserves Korean prose and plain currency amounts without mis-triggering inline math.
 */
export function splitMathSegments(input: string): MathSegment[] {
  const src = String(input ?? '');
  if (!src.includes('$')) return [{ kind: 'text', content: src }];

  const out: MathSegment[] = [];
  let i = 0;
  let textBuf = '';

  const flushText = () => {
    if (textBuf) {
      out.push({ kind: 'text', content: textBuf });
      textBuf = '';
    }
  };

  while (i < src.length) {
    if (src[i] === '\\' && src[i + 1] === '$') {
      textBuf += '$';
      i += 2;
      continue;
    }
    if (src[i] === '$' && src[i + 1] === '$') {
      const end = src.indexOf('$$', i + 2);
      if (end > i + 2) {
        flushText();
        out.push({ kind: 'display', content: src.slice(i + 2, end).trim() });
        i = end + 2;
        continue;
      }
    }
    if (src[i] === '$') {
      const end = src.indexOf('$', i + 1);
      if (end > i + 1) {
        const inner = src.slice(i + 1, end);
        if (!inner.includes('\n') && !looksLikeCurrencySpan(inner)) {
          flushText();
          out.push({ kind: 'inline', content: inner.trim() });
          i = end + 1;
          continue;
        }
      }
    }
    textBuf += src[i];
    i += 1;
  }
  flushText();
  return out;
}

export function renderLatexToHtml(tex: string, displayMode: boolean): string {
  try {
    return katex.renderToString(tex, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
      maxExpand: 100,
    });
  } catch {
    return escapeHtml(tex);
  }
}
