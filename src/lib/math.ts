import katex from 'katex';

export interface MathSegment {
  kind: 'text' | 'inline' | 'display';
  content: string;
}

/**
 * Splits prose containing `$...$` or `$$...$$` into safe segments for KaTeX rendering.
 * Preserves Korean prose and plain numbers without mis-triggering on currency.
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
      if (end > i + 1 && !src.slice(i + 1, end).includes('\n')) {
        flushText();
        out.push({ kind: 'inline', content: src.slice(i + 1, end).trim() });
        i = end + 1;
        continue;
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
    });
  } catch {
    return tex;
  }
}

/**
 * Arithmetic verifier ported from H-STEPS `checkSim` for reconstructed calculation items.
 */
export function parseNumericAnswer(text: string): number | null {
  const cleaned = String(text || '')
    .replace(/\$/g, '')
    .replace(/\\frac\s*\{([^}]+)\}\s*\{([^}]+)\}/g, '$1/$2')
    .replace(/[,\s]/g, '')
    .replace(/[^0-9./\-와]/g, ' ')
    .trim()
    .split(' ')[0];
  if (!cleaned) return null;
  const mixed = cleaned.match(/^(-?)(\d+)와(\d+)\/(\d+)$/);
  if (mixed) return (mixed[1] ? -1 : 1) * (Number(mixed[2]) + Number(mixed[3]) / Number(mixed[4]));
  const frac = cleaned.match(/^(-?\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/);
  if (frac) return Number(frac[1]) / Number(frac[2]);
  if (/^-?\d+(?:\.\d+)?$/.test(cleaned)) return Number(cleaned);
  return null;
}

export function verifyCalculationExpr(checkExpr: string | undefined, canonicalAnswer: string): string {
  const expr = String(checkExpr || '').trim();
  if (!expr || !/^[0-9+\-*/().\s]+$/.test(expr)) return '';
  let computed: number;
  try {
    computed = Function(`"use strict"; return (${expr});`)() as number;
  } catch {
    return '';
  }
  const ansVal = parseNumericAnswer(canonicalAnswer);
  if (ansVal === null || !Number.isFinite(computed)) return '';
  const tol = Math.max(1e-6, Math.abs(computed) * 1e-6, /\./.test(canonicalAnswer) ? 0.0051 : 0);
  if (Math.abs(ansVal - computed) > tol) {
    return `정답 검산 경고: 계산식 값(${Number(computed.toFixed(6))})과 제시된 정답(${canonicalAnswer})이 다릅니다. 교사 확인이 필요합니다.`;
  }
  return '';
}
