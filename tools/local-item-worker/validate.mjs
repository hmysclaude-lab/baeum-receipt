/**
 * Standalone JavaScript validation, LaTeX escape repair, examItemJson normalization,
 * ati-figure/1 structural validation, and KaTeX linting for 배움잇다 (`baeum-receipt`).
 * Zero npm dependencies; runs standalone from ~/Library/Application Support/baeum-local-item-worker.
 */
import {
  FIGURE_REFERENCE_RE,
  MAX_ILLUSTRATION_ALT_CHARS,
  sanitizeIllustrationPlan,
} from './style.mjs';

export const FIGURE_SCHEMA_VERSION = 'ati-figure/1';
export const DIFFICULTIES = Object.freeze(['numbers', 'same', 'similar', 'harder']);
export const RESPONSE_KINDS = Object.freeze(['multiple-choice', 'math-input', 'text-input', 'essay']);
export const DRAW_MODES = Object.freeze(['auto', 'figure', 'illustration']);
export const JOB_KINDS = Object.freeze(['reconstruct', 'revise-item', 'redraw-figure']);

export const LIMITS = Object.freeze({
  titleChars: 120,
  conceptChars: 120,
  promptChars: 3000,
  boxItemsMax: 5,
  boxItemChars: 500,
  choiceCountMin: 2,
  choiceCountMax: 5,
  choiceTextChars: 300,
  answerChars: 500,
  acceptableMax: 8,
  hintChars: 1000,
  analysisChars: 1000,
  solutionStepChars: 600,
  solutionStepsMax: 8,
  explanationChars: 4000,
  keptConditionChars: 300,
  checkExprChars: 300,
  figureTextChars: 1000,
});

export const FIGURE_LIMITS = Object.freeze({
  points: 26,
  items: 40,
  functions: 4,
  checks: 30,
  refs: 12,
  values: 4,
  labelChars: 24,
  textChars: 24,
  captionChars: 300,
  coordinate: 1000,
});

export const WIRE = Object.freeze({
  workerId: /^[A-Za-z0-9._-]{1,60}$/,
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  jobId: /^[A-Za-z0-9._-]{1,120}$/,
  leaseToken: /^[A-Za-z0-9._~+/=-]{8,256}$/,
  sourceImageDataUrl: /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/,
  sourceImageB64Chars: 5_600_000,
  modelChars: 100,
  codeChars: 80,
  messageChars: 300,
  versionChars: 60,
  altChars: MAX_ILLUSTRATION_ALT_CHARS,
});

export const UNSAFE_HTML = /<\s*(?:script|iframe|object|embed|style|svg|math|form|img|link|meta)\b|javascript:/i;

const FIGURE_KINDS = Object.freeze(['geometry', 'graph']);
const FIGURE_POINT_RULES = Object.freeze([
  'xy', 'polar', 'along', 'midpoint', 'divide', 'foot', 'intersect',
  'circumcenter', 'incenter', 'centroid', 'orthocenter',
  'rotate', 'reflect', 'translate', 'line-circle', 'circle-circle', 'on-graph',
]);
const FIGURE_MARKS = Object.freeze(['none', 'dot', 'open']);
const FIGURE_ITEM_TYPES = Object.freeze([
  'polygon', 'segment', 'line', 'ray', 'circle', 'arc', 'angle', 'right-angle',
  'ticks', 'length', 'parallel', 'text', 'curve', 'vguide', 'hguide', 'hline', 'vline', 'area',
]);
const FIGURE_STYLES = Object.freeze(['solid', 'dashed', 'fill']);
const FIGURE_CHECK_TYPES = Object.freeze([
  'len', 'angle', 'parallel', 'perp', 'collinear', 'ratio', 'equal', 'oncircle', 'ongraph', 'tangent',
]);
const POINT_NAME_RE = /^(?:[A-Z][0-9']?|[A-Z]'')$/;
const FN_NAME_RE = /^[a-hk-z]$/;
const FORBIDDEN_FIGURE_LABEL = /[<>"`]|&[a-z#]|https?:|www\.|javascript:|\\(?!(?:circ|degree|angle|triangle|pi|theta|alpha|beta|gamma|perp|parallel|sqrt|cdot|times|prime|overline|square)\b)/i;

export class ValidationError extends Error {
  constructor(message) { super(message); this.name = 'ValidationError'; }
}
const fail = message => { throw new ValidationError(message); };

// ---- LaTeX escape repair (ported from ATIMATH validate.mjs) --------------------------------------------------------

export const LATEX_N_COMMANDS = new Set(('ne neq nu nabla not notin ni nmid nleq ngeq nleqq ngeqq nleqslant ngeqslant nless ngtr nlessdot ' +
  'nsubseteq nsupseteq nsubseteqq nsupseteqq nsubset nsupset newline natural nearrow nwarrow neg nexists nolimits nonumber notag ' +
  'nparallel nrightarrow nleftarrow nleftrightarrow nLeftarrow nRightarrow nLeftrightarrow ncong nsim nprec nsucc npreceq nsucceq ' +
  'nshortmid nshortparallel ntriangleleft ntriangleright ntrianglelefteq ntrianglerighteq nvdash nvDash nVdash nVDash normalsize ' +
  'nobreak nobreakspace negthinspace negmedspace negthickspace').split(' '));

export const LATEX_T_REST = Object.freeze(new Set([
  'imes', 'frac', 'binom', 'ext', 'extbf', 'extit', 'extrm', 'extsf', 'exttt', 'extnormal', 'extstyle', 'extcolor',
  'heta', 'au', 'an', 'anh', 'riangle', 'riangleleft', 'riangleright', 'riangledown', 'riangleq',
  'o', 'op', 'ilde', 'herefore', 'iny', 'hickapprox', 'hicksim',
]));
const MATH_ONLY_T_REST = Object.freeze(new Set(['o', 'an', 'op']));
export const LATEX_F_REST = Object.freeze(new Set(['rac', 'orall', 'lat', 'rown', 'ootnotesize', 'box']));
export const LATEX_B_REST = Object.freeze(new Set([
  'inom', 'eta', 'ar', 'oxed', 'egin',
  'ig', 'igl', 'igr', 'igg', 'iggl', 'iggr',
  'igcap', 'igcup', 'igominus', 'igoplus', 'igotimes', 'igodot',
  'igvee', 'igwedge', 'igsqcup', 'iguplus', 'igcirc', 'igstar',
  'lacksquare', 'oxtimes',
  'ullet', 'ackslash', 'ot', 'owtie', 'ecause', 'oldsymbol', 'mod', 'old',
]));
export const LATEX_R_REST = Object.freeze(new Set([
  'ight', 'ightarrow', 'ightleftharpoons', 'ho', 'angle', 'ceil', 'floor', 'brace', 'brack', 'vert', 'Vert', 'times', 'm',
]));
const TEXT_ARG_COMMANDS = Object.freeze(new Set([
  'text', 'textbf', 'textit', 'textrm', 'textsf', 'texttt', 'textnormal',
  'operatorname', 'mbox', 'hbox', 'mathrm', 'mathbf', 'mathsf', 'mathit', 'mathtt',
]));

const isAsciiLetter = ch => {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
};
const readAsciiLetters = (text, start) => {
  let i = start;
  while (i < text.length && isAsciiLetter(text[i])) i++;
  return i;
};
const isImesPrev = ch => ch.length === 1 && (/[0-9})\]]/.test(ch) || /\s/.test(ch));
const isImesNext = ch => ch === '' || /[0-9{(\[\\\-]/.test(ch) || /\s/.test(ch);
const isRmFollow = ch => ch === '' || ch === '{' || ch === ' ' || ch === '\t' || ch === '}' || ch === '$';

function skipBraceGroup(text, openIdx) {
  let depth = 0;
  let i = openIdx;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) { i += 2; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return text.length;
}

function restoreUnambiguousControlEscapes(text) {
  // eslint-disable-next-line no-control-regex
  if (!/[\u0008\u0009\u000c\u000d]/.test(text)) return text;
  let out = '';
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 0x09 || code === 0x0c || code === 0x08 || code === 0x0d) {
      const end = readAsciiLetters(text, i + 1);
      if (end > i + 1) {
        const letters = text.slice(i + 1, end);
        if (code === 0x09 && !MATH_ONLY_T_REST.has(letters) && LATEX_T_REST.has(letters)) { out += '\\t' + letters; i = end; continue; }
        if (code === 0x0c && LATEX_F_REST.has(letters)) { out += '\\f' + letters; i = end; continue; }
        if (code === 0x08 && LATEX_B_REST.has(letters)) { out += '\\b' + letters; i = end; continue; }
        if (code === 0x0d && letters !== 'm' && LATEX_R_REST.has(letters)) { out += '\\r' + letters; i = end; continue; }
      }
    }
    out += text[i];
    i++;
  }
  return out;
}

function hasLatexRowBreakBefore(text, pos) {
  let k = pos - 1;
  while (k >= 0 && (text[k] === ' ' || text[k] === '\t')) k--;
  if (k >= 0 && text[k] === ']') {
    let open = k - 1;
    while (open >= 0 && k - open <= 16 && text[open] !== '[' && text[open] !== '\n' && text[open] !== '\r') open--;
    if (open >= 0 && text[open] === '[') {
      k = open - 1;
      if (k >= 0 && text[k] === '*') k--;
      while (k >= 0 && (text[k] === ' ' || text[k] === '\t')) k--;
    }
  }
  let bs = 0;
  while (k >= 0 && text[k] === '\\') { bs++; k--; }
  return bs >= 2 && bs % 2 === 0;
}

function matchSplitMathBreak(text, pos) {
  const ch = text[pos];
  if (ch !== '\n' && ch !== '\r') return null;
  if (ch === '\r' && text[pos + 1] === '\n') return null;
  const end = readAsciiLetters(text, pos + 1);
  if (end <= pos + 1) return null;
  const letters = text.slice(pos + 1, end);
  if (ch === '\n' && LATEX_N_COMMANDS.has('n' + letters)) {
    if (hasLatexRowBreakBefore(text, pos)) return null;
    return { prefix: '\\n', end };
  }
  if (LATEX_R_REST.has(letters)) {
    if (letters === 'm' && (ch !== '\r' || !isRmFollow(end < text.length ? text[end] : ''))) return null;
    return { prefix: '\\r', end };
  }
  return null;
}

function hasClosingDoubleDollar(text, start) {
  let p = start;
  while (p < text.length) {
    const ch = text[p];
    if (ch === '\\' && (text[p + 1] === '\\' || text[p + 1] === '$')) { p += 2; continue; }
    if (ch === '$' && text[p + 1] === '$') return true;
    p++;
  }
  return false;
}

function continuationClosesMath(text, start, delim) {
  let p = start;
  while (p < text.length) {
    const ch = text[p];
    if (ch === '\\' && (text[p + 1] === '\\' || text[p + 1] === '$')) { p += 2; continue; }
    if (ch === '$') {
      if (delim === '$$') {
        if (text[p + 1] === '$') return true;
        p++;
        continue;
      }
      return true;
    }
    if (ch === '\n' || ch === '\r') {
      const chained = matchSplitMathBreak(text, p);
      if (chained) { p = chained.end; continue; }
      return false;
    }
    p++;
  }
  return false;
}

function repairSplitMathLines(text) {
  if (!text.includes('$') || (!text.includes('\n') && !text.includes('\r'))) return text;
  let out = '';
  let mathDelim = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && (text[i + 1] === '\\' || text[i + 1] === '$')) { out += ch + text[i + 1]; i += 2; continue; }
    if (ch === '$') {
      if (mathDelim === '') {
        if (text[i + 1] === '$') { mathDelim = '$$'; out += '$$'; i += 2; }
        else { mathDelim = '$'; out += '$'; i++; }
      } else if (mathDelim === '$$') {
        if (text[i + 1] === '$') { mathDelim = ''; out += '$$'; i += 2; }
        else { out += '$'; i++; }
      } else {
        mathDelim = '';
        out += '$';
        i++;
      }
      continue;
    }
    if ((ch === '\n' || ch === '\r') && mathDelim !== '') {
      const hit = matchSplitMathBreak(text, i);
      if (hit && continuationClosesMath(text, hit.end, mathDelim)) {
        out += hit.prefix + text.slice(i + 1, hit.end);
        i = hit.end;
        continue;
      }
      if (mathDelim === '$' || !hasClosingDoubleDollar(text, i + 1)) mathDelim = '';
      out += ch;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function repairMathSpanContent(body, restoreMathOnlyControls) {
  let out = '';
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === '\\') {
      const end = readAsciiLetters(body, i + 1);
      if (end > i + 1) {
        const cmd = body.slice(i + 1, end);
        if (TEXT_ARG_COMMANDS.has(cmd)) {
          let p = end;
          if (body[p] === '*') p++;
          while (p < body.length && (body[p] === ' ' || body[p] === '\t')) p++;
          if (body[p] === '{') {
            const afterGroup = skipBraceGroup(body, p);
            out += body.slice(i, afterGroup);
            i = afterGroup;
            continue;
          }
        }
        out += body.slice(i, end);
        i = end;
        continue;
      }
      if (i + 1 < body.length) { out += body.slice(i, i + 2); i += 2; }
      else { out += ch; i++; }
      continue;
    }
    if (restoreMathOnlyControls) {
      const code = ch.charCodeAt(0);
      if (code === 0x09) {
        const end = readAsciiLetters(body, i + 1);
        if (end > i + 1 && MATH_ONLY_T_REST.has(body.slice(i + 1, end))) {
          out += '\\t' + body.slice(i + 1, end);
          i = end;
          continue;
        }
      } else if (code === 0x0d) {
        const end = readAsciiLetters(body, i + 1);
        if (end === i + 2 && body[i + 1] === 'm' && isRmFollow(end < body.length ? body[end] : '')) {
          out += '\\rm';
          i = end;
          continue;
        }
      }
    }
    const prev = i > 0 ? body[i - 1] : '';
    if (ch === 't' && body.startsWith('times', i) && prev !== '\\' && !isAsciiLetter(prev)) {
      const next = i + 5 < body.length ? body[i + 5] : '';
      if (!isAsciiLetter(next)) { out += '\\times'; i += 5; continue; }
    }
    if (ch === 'i' && body.startsWith('imes', i) && isImesPrev(prev)) {
      const next = i + 4 < body.length ? body[i + 4] : '';
      if (isImesNext(next)) { out += '\\times'; i += 4; continue; }
    }
    if (ch === 'r' && body.startsWith('rac{', i) && prev !== '\\' && !isAsciiLetter(prev)) {
      out += '\\frac{';
      i += 4;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function mapMathSpans(text, transformMath) {
  if (!text.includes('$')) return text;
  const lines = text.split('\n');
  let changed = false;
  const mapped = lines.map(line => {
    if (!line.includes('$')) return line;
    let out = '';
    let i = 0;
    while (i < line.length) {
      const ch = line[i];
      if (ch === '\\' && (line[i + 1] === '\\' || line[i + 1] === '$')) { out += ch + line[i + 1]; i += 2; continue; }
      if (ch === '$') {
        const delim = line[i + 1] === '$' ? '$$' : '$';
        const bodyStart = i + delim.length;
        let j = bodyStart;
        let found = -1;
        while (j < line.length) {
          if (line[j] === '\\' && (line[j + 1] === '\\' || line[j + 1] === '$')) { j += 2; continue; }
          if (delim === '$$') {
            if (line[j] === '$' && line[j + 1] === '$') { found = j; break; }
          } else if (line[j] === '$') { found = j; break; }
          j++;
        }
        if (found > bodyStart) {
          const body = line.slice(bodyStart, found);
          const nextBody = transformMath(body);
          if (nextBody !== body) changed = true;
          out += delim + nextBody + delim;
          i = found + delim.length;
          continue;
        }
        out += delim;
        i += delim.length;
        continue;
      }
      out += ch;
      i++;
    }
    return out;
  });
  return changed ? mapped.join('\n') : text;
}

export function repairControlDamagedLatex(text) {
  if (!text) return text;
  const step1 = restoreUnambiguousControlEscapes(text);
  const step2 = repairSplitMathLines(step1);
  return mapMathSpans(step2, body => repairMathSpanContent(body, true));
}

function repairBareMathText(text) {
  if (!text || text.includes('$') || /[가-힣]/.test(text)) return text;
  return repairMathSpanContent(text, false);
}

const escapedAt = (whole, offset) => offset > 0 && whole[offset - 1] === '\\';
export function unescapeLiteralBreaks(text) {
  return text
    .replace(/\\r\\n/g, (match, offset, whole) => escapedAt(whole, offset) ? match : '\n')
    .replace(/\\n([A-Za-z]*)/g, (match, letters, offset, whole) =>
      escapedAt(whole, offset) || LATEX_N_COMMANDS.has('n' + letters) ? match : '\n' + letters)
    .replace(/\\r(?![A-Za-z])/g, (match, offset, whole) => escapedAt(whole, offset) ? match : '\n')
    .replace(/\\t(?![A-Za-z])/g, (match, offset, whole) => escapedAt(whole, offset) ? match : ' ');
}

export function cleanLine(value, max, label, required = true, bareMath = false) {
  if (typeof value !== 'string') {
    if (!required && (value === undefined || value === null)) return '';
    fail(`${label} 형식이 올바르지 않습니다.`);
  }
  const repaired = repairControlDamagedLatex(value);
  const mathRepaired = bareMath ? repairBareMathText(repaired) : repaired;
  // eslint-disable-next-line no-control-regex
  const normalized = unescapeLiteralBreaks(mathRepaired).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  if (required && !normalized) fail(`${label} 내용이 비어 있습니다.`);
  if (normalized.length > max) fail(`${label} 길이가 너무 깁니다.`);
  if (UNSAFE_HTML.test(normalized)) fail(`${label}에 허용되지 않는 태그가 포함되어 있습니다.`);
  return normalized;
}

export const isDifficulty = value => typeof value === 'string' && DIFFICULTIES.includes(value);
export const isResponseKind = value => typeof value === 'string' && RESPONSE_KINDS.includes(value);
export const isDrawMode = value => typeof value === 'string' && DRAW_MODES.includes(value);

// ---- 배움잇다 box / points / ati-figure/1 helpers -------------------------------------------------------------------

export function readExamPoints(raw) {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\s*[234]\s*점?\s*$/.test(raw) ? Number.parseInt(raw, 10) : NaN;
  return n === 2 || n === 3 || n === 4 ? n : undefined;
}

export function splitPointsMark(stem) {
  const m = /\[\s*([234])\s*점\s*\]\s*$/.exec(String(stem ?? ''));
  return m ? { stem: String(stem).slice(0, m.index).trimEnd(), points: readExamPoints(m[1]) } : { stem: String(stem ?? ''), points: undefined };
}

export function cleanExamBox(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = raw.kind === 'statements' ? 'statements' : raw.kind === 'conditions' ? 'conditions' : null;
  if (!kind) return null;
  const items = Array.isArray(raw.items)
    ? raw.items
        .filter(x => typeof x === 'string')
        .map(x => cleanLine(x, LIMITS.boxItemChars, '조건 상자 항목', false))
        .filter(Boolean)
        .slice(0, LIMITS.boxItemsMax)
    : [];
  return items.length ? { kind, items } : null;
}

function cleanFigureLabel(raw, max) {
  if (typeof raw !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const s = raw.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  if (FORBIDDEN_FIGURE_LABEL.test(s)) return '';
  return s;
}

function safeFinite(v, fallback = 0) {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || Math.abs(n) > FIGURE_LIMITS.coordinate) return fallback;
  return Math.round(n * 1e6) / 1e6;
}

/**
 * Lightweight structural sanitizer for `ati-figure/1` (fills default keys like `gateAiFigure`).
 * Returns `{ figure, errors }`: the Cloudflare Worker runs the full geometric solver on finish,
 * while local structural validation catches broken schemas before shipping.
 */
export function cleanFigureSpec(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { figure: null, errors: [] };
  const errors = [];
  const kind = FIGURE_KINDS.includes(raw.kind) ? raw.kind : null;
  if (!kind) errors.push('figure.kind 는 "geometry" 또는 "graph" 여야 합니다.');
  const caption = cleanFigureLabel(raw.caption, FIGURE_LIMITS.captionChars);
  if (!caption) errors.push('figure.caption(대체 글)이 비어 있거나 허용되지 않은 기호가 있습니다.');

  const defaultAxes = { xMin: 0, xMax: 0, yMin: 0, yMax: 0, xStep: 0, yStep: 0, xName: '', yName: '', equal: false, grid: false };
  const rawAxes = raw.axes && typeof raw.axes === 'object' && !Array.isArray(raw.axes) ? raw.axes : defaultAxes;
  const axes = kind === 'graph'
    ? {
        xMin: safeFinite(rawAxes.xMin, -5),
        xMax: safeFinite(rawAxes.xMax, 5),
        yMin: safeFinite(rawAxes.yMin, -5),
        yMax: safeFinite(rawAxes.yMax, 5),
        xStep: Math.max(0, safeFinite(rawAxes.xStep, 1)),
        yStep: Math.max(0, safeFinite(rawAxes.yStep, 1)),
        xName: cleanFigureLabel(rawAxes.xName ?? 'x', 4) || 'x',
        yName: cleanFigureLabel(rawAxes.yName ?? 'y', 4) || 'y',
        equal: Boolean(rawAxes.equal),
        grid: Boolean(rawAxes.grid),
      }
    : defaultAxes;
  if (kind === 'graph' && (axes.xMin >= axes.xMax || axes.yMin >= axes.yMax)) {
    errors.push('figure.axes 의 최소/최대 범위가 올바르지 않습니다.');
  }

  const seenPoints = new Set();
  const points = [];
  if (Array.isArray(raw.points)) {
    for (const p of raw.points.slice(0, FIGURE_LIMITS.points)) {
      if (!p || typeof p !== 'object') continue;
      const name = typeof p.name === 'string' ? p.name.trim() : '';
      if (!POINT_NAME_RE.test(name)) { errors.push(`점 이름 형식이 올바르지 않습니다(${name || '빈 값'}).`); continue; }
      if (seenPoints.has(name)) { errors.push(`점 이름이 중복됩니다: ${name}`); continue; }
      if (!FIGURE_POINT_RULES.includes(p.rule)) { errors.push(`점 ${name}의 rule이 올바르지 않습니다.`); continue; }
      seenPoints.add(name);
      points.push({
        name,
        rule: p.rule,
        refs: Array.isArray(p.refs) ? p.refs.filter(r => typeof r === 'string' && (POINT_NAME_RE.test(r) || FN_NAME_RE.test(r))).slice(0, FIGURE_LIMITS.refs) : [],
        values: Array.isArray(p.values) ? p.values.slice(0, FIGURE_LIMITS.values).map(v => safeFinite(v, 0)) : [],
        mark: FIGURE_MARKS.includes(p.mark) ? p.mark : 'none',
        label: p.label === undefined ? name : cleanFigureLabel(p.label, FIGURE_LIMITS.labelChars),
      });
    }
  }

  const seenFns = new Set();
  const functions = [];
  if (Array.isArray(raw.functions)) {
    for (const f of raw.functions.slice(0, FIGURE_LIMITS.functions)) {
      if (!f || typeof f !== 'object') continue;
      const name = typeof f.name === 'string' ? f.name.trim() : '';
      const expr = typeof f.expr === 'string' ? f.expr.trim().slice(0, 120) : '';
      if (!FN_NAME_RE.test(name) || seenFns.has(name) || !expr) { errors.push('figure.functions 항목이 올바르지 않습니다.'); continue; }
      seenFns.add(name);
      functions.push({
        name,
        expr,
        min: safeFinite(f.min, 0),
        max: safeFinite(f.max, 0),
        style: f.style === 'dashed' ? 'dashed' : 'solid',
        label: cleanFigureLabel(f.label ?? '', FIGURE_LIMITS.labelChars),
      });
    }
  }

  const items = [];
  if (Array.isArray(raw.items)) {
    for (const item of raw.items.slice(0, FIGURE_LIMITS.items)) {
      if (!item || typeof item !== 'object') continue;
      if (!FIGURE_ITEM_TYPES.includes(item.type)) { errors.push(`figure.items type이 올바르지 않습니다(${item.type}).`); continue; }
      items.push({
        type: item.type,
        refs: Array.isArray(item.refs) ? item.refs.filter(r => typeof r === 'string' && (POINT_NAME_RE.test(r) || FN_NAME_RE.test(r))).slice(0, FIGURE_LIMITS.refs) : [],
        values: Array.isArray(item.values) ? item.values.slice(0, FIGURE_LIMITS.values).map(v => safeFinite(v, 0)) : [],
        text: cleanFigureLabel(item.text ?? '', FIGURE_LIMITS.textChars),
        style: FIGURE_STYLES.includes(item.style) ? item.style : 'solid',
      });
    }
  }
  if (!items.length) errors.push('figure.items 에 그릴 요소가 없습니다.');

  const checks = [];
  if (Array.isArray(raw.checks)) {
    for (const c of raw.checks.slice(0, FIGURE_LIMITS.checks)) {
      if (!c || typeof c !== 'object') continue;
      if (!FIGURE_CHECK_TYPES.includes(c.type)) continue;
      checks.push({
        type: c.type,
        refs: Array.isArray(c.refs) ? c.refs.filter(r => typeof r === 'string' && (POINT_NAME_RE.test(r) || FN_NAME_RE.test(r))).slice(0, FIGURE_LIMITS.refs) : [],
        values: Array.isArray(c.values) ? c.values.slice(0, FIGURE_LIMITS.values).map(v => safeFinite(v, 0)) : [],
      });
    }
  }

  if (errors.length) return { figure: null, errors };
  return {
    figure: { schemaVersion: FIGURE_SCHEMA_VERSION, kind, caption, axes, points, functions, items, checks },
    errors: [],
  };
}

// ---- Math answer equivalence & choice sorting -----------------------------------------------------------------------

export function normalizeMathToken(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^\$+|\$+$/g, '')
    .replace(/\\left|\\right|\\,|\\;|\\!|\\:/g, '')
    .replace(/\\cdot/g, '*')
    .replace(/\\times/g, '*')
    .replace(/\\div/g, '/')
    .replace(/−/g, '-')
    .replace(/\s+/g, '')
    .toLowerCase();
}

export function scalarValue(raw) {
  const text = normalizeMathToken(raw).replace(/^\+/, '').replace(/\\d?frac\{(-?[\d.]+)\}\{(-?[\d.]+)\}/g, '($1)/($2)');
  let match = /^(-?)\(?(-?\d+(?:\.\d+)?)\)?\/\(?(-?\d+(?:\.\d+)?)\)?$/.exec(text);
  if (match) {
    const denominator = Number(match[3]);
    if (!denominator) return NaN;
    return (match[1] ? -1 : 1) * Number(match[2]) / denominator;
  }
  match = /^-?\d+(?:\.\d+)?$/.exec(text);
  return match ? Number(text) : NaN;
}

export function choiceSortKey(text) {
  const bare = String(text ?? '').trim()
    .replace(/^\$+|\$+$/g, '')
    .replace(/\^\s*\{?\s*\\circ\s*\}?|°/g, '')
    .replace(/(?:\\[,;! ]|~|\s)*(?:\\(?:mathrm|text|textrm)\s*\{[^{}]*\}(?:\^\{?\d\}?)?|[a-zA-Z㎝㎠㎤%]+(?:\^\{?\d\}?)?|[가-힣]+)\s*$/, '');
  return scalarValue(bare);
}

export function answersLocallyEqual(a, b) {
  const left = normalizeMathToken(a);
  const right = normalizeMathToken(b);
  if (left && left === right) return true;
  const x = scalarValue(a);
  const y = scalarValue(b);
  return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(x), Math.abs(y));
}

// ---- examItemJson normalization & linting --------------------------------------------------------------------------

/**
 * Normalizes an authored item to `baeum-receipt`'s `examItemJson` contract.
 * Returns `{ item, illustrationPlan, figureErrors }`. Throws `ValidationError` on invalid required fields.
 */
export function normalizeExamItem(raw, opts = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('문항 JSON 형식이 올바르지 않습니다.');
  const difficulty = isDifficulty(opts.difficulty) ? opts.difficulty : (isDifficulty(raw.difficulty) ? raw.difficulty : 'same');
  const forcedKind = opts.responseKind && opts.responseKind !== 'auto' && isResponseKind(opts.responseKind) ? opts.responseKind : null;
  const responseKind = forcedKind ?? (isResponseKind(raw.responseKind) ? raw.responseKind : 'math-input');

  const marked = splitPointsMark(cleanLine(raw.prompt, LIMITS.promptChars, '문제 지문'));
  const prompt = marked.stem;
  const title = cleanLine(raw.title, LIMITS.titleChars, '제목');
  const conceptTag = cleanLine(raw.conceptTag, LIMITS.conceptChars, '개념 태그', false) || '동형 문항';
  const hint = cleanLine(raw.hint, LIMITS.hintChars, '힌트', false);
  const explanation = cleanLine(raw.explanation, LIMITS.explanationChars, '해설');
  const keptCondition = cleanLine(raw.keptCondition ?? '', LIMITS.keptConditionChars, '유지 조건', false);
  const checkExpr = cleanLine(raw.checkExpr ?? '', LIMITS.checkExprChars, '검산식', false);
  const figureText = cleanLine(raw.figureText ?? '', LIMITS.figureTextChars, '그림 설명', false);
  const box = cleanExamBox(raw.box);

  let analysis = { strategy: '', commonMistake: '' };
  if (raw.analysis && typeof raw.analysis === 'object' && !Array.isArray(raw.analysis)) {
    analysis = {
      strategy: cleanLine(raw.analysis.strategy ?? '', LIMITS.analysisChars, '풀이 전략', false),
      commonMistake: cleanLine(raw.analysis.commonMistake ?? '', LIMITS.analysisChars, '자주 하는 실수', false),
    };
  }

  let solutionSteps = [];
  if (Array.isArray(raw.solutionSteps)) {
    solutionSteps = raw.solutionSteps
      .filter(s => typeof s === 'string' && s.trim())
      .slice(0, LIMITS.solutionStepsMax)
      .map((s, idx) => cleanLine(s, LIMITS.solutionStepChars, `풀이 ${idx + 1}단계`));
  }
  if (solutionSteps.length < 2) fail('단계별 풀이는 최소 2단계 이상이어야 합니다.');

  const rawAnswer = raw.answer && typeof raw.answer === 'object' && !Array.isArray(raw.answer) ? raw.answer : null;
  if (!rawAnswer) fail('정답 정보가 없습니다.');
  const bareMath = responseKind === 'math-input';

  let choices = [];
  let choiceId = '';
  let canonical = '';
  let acceptable = [];

  if (responseKind === 'multiple-choice') {
    if (!Array.isArray(raw.choices) || raw.choices.length < LIMITS.choiceCountMin || raw.choices.length > LIMITS.choiceCountMax) {
      fail('객관식 보기는 2~5개여야 합니다.');
    }
    let entries = raw.choices.map((c, idx) => {
      if (!c || typeof c !== 'object' || Array.isArray(c)) fail('객관식 보기 형식이 올바르지 않습니다.');
      const oldId = typeof c.id === 'string' && c.id.trim() ? c.id.trim() : String(idx + 1);
      const text = cleanLine(c.text, LIMITS.choiceTextChars, `보기 ${idx + 1}`);
      return { oldId, text };
    });
    // Sort numeric choices ascending (CSAT convention) and remap choiceId.
    const keys = entries.map(e => choiceSortKey(e.text));
    if (keys.every(Number.isFinite) && new Set(keys).size === keys.length) {
      entries = entries.map((e, idx) => ({ ...e, key: keys[idx] })).sort((a, b) => a.key - b.key);
    }
    const idMap = new Map(entries.map((e, idx) => [e.oldId, String(idx + 1)]));
    const seenTexts = new Set();
    choices = entries.map((e, idx) => {
      const key = e.text.toLowerCase().replace(/\s+/g, '');
      if (seenTexts.has(key)) fail('중복된 객관식 보기가 있습니다.');
      seenTexts.add(key);
      return { id: String(idx + 1), text: e.text };
    });
    const claimedRaw = String(rawAnswer.choiceId ?? '').trim().replace(/[①-⑤]/g, ch => String('①②③④⑤'.indexOf(ch) + 1));
    choiceId = idMap.get(claimedRaw) ?? claimedRaw;
    const chosen = choices.find(c => c.id === choiceId);
    if (!chosen) fail('객관식 정답 보기 id가 보기 목록에 없습니다.');
    canonical = chosen.text;
  } else {
    canonical = cleanLine(rawAnswer.canonical, LIMITS.answerChars, '정답', true, bareMath);
    if (Array.isArray(rawAnswer.acceptable)) {
      acceptable = [...new Set(
        rawAnswer.acceptable
          .filter(x => typeof x === 'string' && x.trim())
          .slice(0, LIMITS.acceptableMax)
          .map(x => cleanLine(x, LIMITS.answerChars, '인정 답안', true, bareMath)),
      )];
    }
  }

  // Points handling
  let points;
  if (opts.fixedPoints !== undefined) {
    points = opts.fixedPoints;
  } else if (opts.includePoints === true) {
    points = readExamPoints(raw.points) ?? marked.points ?? (difficulty === 'harder' ? 4 : 3);
  }

  // Visuals: enforce drawMode and mutual exclusion between ati-figure/1 and illustrationPlan.
  const drawMode = isDrawMode(opts.drawMode) ? opts.drawMode : 'auto';
  const cleanedFig = raw.figure && typeof raw.figure === 'object' ? cleanFigureSpec(raw.figure) : { figure: null, errors: [] };
  let figure = drawMode === 'illustration' ? null : cleanedFig.figure;
  let figureErrors = drawMode === 'illustration' ? [] : cleanedFig.errors;
  let illustrationPlan = drawMode === 'figure' ? null : sanitizeIllustrationPlan(raw.illustrationPlan);
  if (figure && illustrationPlan) {
    // Never attach both; ati-figure/1 wins in auto mode unless illustration was explicitly forced.
    illustrationPlan = null;
  }

  const item = {
    title,
    conceptTag,
    difficulty,
    responseKind,
    prompt,
    box,
    ...(points ? { points } : {}),
    choices,
    answer: { choiceId, canonical, acceptable },
    hint,
    explanation,
    analysis,
    solutionSteps,
    keptCondition,
    checkExpr,
    figureText,
    figure,
    illustration: null,
  };

  return { item, illustrationPlan, figureErrors };
}

// ---- Linter --------------------------------------------------------------------------------------------------------

const TAG_NAMES = 'a|abbr|address|area|article|aside|audio|base|bdi|bdo|blockquote|body|br|button|canvas|caption|center|circle|cite|code|col|colgroup|data|dd|defs|del|details|dfn|dialog|div|dl|dt|ellipse|em|fieldset|figcaption|figure|font|footer|foreignObject|g|h[1-6]|head|header|hr|html|input|ins|kbd|label|legend|li|line|main|map|mark|marquee|nav|noscript|ol|optgroup|option|output|p|param|path|picture|polygon|polyline|pre|progress|rect|rp|rt|ruby|samp|section|select|small|source|span|strike|strong|sub|summary|sup|table|tbody|td|template|text|textarea|tfoot|th|thead|time|title|tr|track|tspan|tt|ul|use|var|video|wbr';
const RAW_TAG = new RegExp(`<\\s*/\\s*[A-Za-z][A-Za-z0-9]*\\s*>|<\\s*(?:${TAG_NAMES.split('|').filter(name => name.length > 1).join('|')})(?:\\s[^<>]*)?/?>|<!--|<!\\[CDATA\\[|<\\?xml`, 'i');
const MATH_SPANS = /\$\$[^\n]+?\$\$|\$[^$\n]+\$/g;

function hasBrokenLatexInMath(value) {
  let found = false;
  mapMathSpans(value, body => {
    if (found) return body;
    let i = 0;
    while (i < body.length) {
      const ch = body[i];
      if (ch === '\\') {
        const end = readAsciiLetters(body, i + 1);
        if (end > i + 1) {
          const cmd = body.slice(i + 1, end);
          if (TEXT_ARG_COMMANDS.has(cmd)) {
            let p = end;
            if (body[p] === '*') p++;
            while (p < body.length && (body[p] === ' ' || body[p] === '\t')) p++;
            if (body[p] === '{') { i = skipBraceGroup(body, p); continue; }
          }
          i = end;
          continue;
        }
        i += i + 1 < body.length ? 2 : 1;
        continue;
      }
      const prev = i > 0 ? body[i - 1] : '';
      if (ch === 'i' && body.startsWith('imes', i) && prev !== '\\' && !isAsciiLetter(prev)) {
        const next = i + 4 < body.length ? body[i + 4] : '';
        if (!isAsciiLetter(next)) { found = true; return body; }
      }
      if (ch === 'r' && body.startsWith('rac{', i) && prev !== '\\' && !isAsciiLetter(prev)) {
        found = true;
        return body;
      }
      i++;
    }
    return body;
  });
  return found;
}

function examTextFields(item) {
  const fields = [
    ['제목', item.title],
    ['개념 태그', item.conceptTag],
    ['문제 지문', item.prompt],
    ['힌트', item.hint],
    ['해설', item.explanation],
    ['정답', item.answer?.canonical],
  ];
  (item.box?.items ?? []).forEach((t, idx) => fields.push([`조건 상자 ${idx + 1}`, t]));
  (item.answer?.acceptable ?? []).forEach((t, idx) => fields.push([`인정 답안 ${idx + 1}`, t]));
  (item.choices ?? []).forEach((c, idx) => fields.push([`보기 ${idx + 1}`, c.text]));
  if (item.analysis) {
    fields.push(['풀이 전략', item.analysis.strategy], ['자주 하는 실수', item.analysis.commonMistake]);
  }
  (item.solutionSteps ?? []).forEach((s, idx) => fields.push([`풀이 ${idx + 1}단계`, s]));
  return fields.filter(([, v]) => typeof v === 'string' && v);
}

/** Deterministic standalone-number answer leak check on figure/alt labels. */
const NUM_RE = /(?<![A-Za-z\\])-?\d+(?:\.\d+)?/g;
const numbersIn = text => new Set((String(text).replace(/\\(?:,|;|!|:|quad|qquad)/g, ' ').match(NUM_RE) ?? []).map(v => String(Number(v))));

function standaloneAnswerNumber(item) {
  const raw = String(item?.answer?.canonical ?? '')
    .replace(/\$/g, '')
    .replace(/\\(?:,|;|!|:)/g, '')
    .replace(/\^\s*\{?\\circ\}?|°/g, '')
    .replace(/\\(?:mathrm|text|textrm)\s*\{[^}]*\}/g, '')
    .replace(/\s*(?:cm|㎝|m|개|명|점|원|cm\^2|㎠|도)\s*$/g, '')
    .trim();
  return /^-?\d+(?:\.\d+)?$/.test(raw) ? String(Number(raw)) : null;
}

export function lintExamItem(item, { requireFiveChoices = true, illustrationPlan = null } = {}) {
  const issues = [];
  for (const [label, value] of examTextFields(item)) {
    if (RAW_TAG.test(value)) issues.push(`${label}에 HTML/SVG 태그가 있습니다. 태그 없이 글과 $…$ 수식으로만 쓰세요.`);
    if (/(?<!\\)\\[()[\]]/.test(value)) issues.push(`${label}에 \\( \\) 또는 \\[ \\] 수식 구분자가 있습니다. $…$ 또는 $$…$$ 만 쓰세요.`);
    if (/\\begin\s*\{\s*(?:tikzpicture|figure|table|tabular|document|center|enumerate|itemize)\s*\}/.test(value)) {
      issues.push(`${label}에 KaTeX가 지원하지 않는 LaTeX 환경이 있습니다.`);
    }
    if (hasBrokenLatexInMath(value)) issues.push(`${label}의 수식 안에 역슬래시가 빠진 명령(imes, rac{)이 있습니다.`);
    const lines = value.split('\n');
    for (const line of lines) {
      const leftover = line.replace(/\\\$/g, '').replace(/\$\$[^\n]+?\$\$|\$[^$\n]+\$/g, '');
      if (leftover.includes('$')) { issues.push(`${label}의 한 줄 안에서 $ 짝이 맞지 않습니다.`); break; }
    }
    if (lines.some(line => (line.replace(/\$\$[^\n]+?\$\$|\$[^$\n]+\$/g, '').match(/_/g) ?? []).length >= 2)) {
      issues.push(`${label}의 한 줄에서 수식 밖에 밑줄(_)이 두 번 이상 있습니다.`);
    }
    if (/\*\*/.test(value) && /\$[^$\n]*\*\*[^$\n]*\$/.test(value)) {
      issues.push(`${label}의 수식 안에 ** 가 있습니다. 거듭제곱은 ^ 로 쓰세요.`);
    }
    if (lines.filter(line => /^\s*\|.*\|\s*$/.test(line.replace(MATH_SPANS, ''))).length >= 2) {
      issues.push(`${label}에 Markdown 표(| … |)가 있습니다. $$\\begin{array}{c|c}…\\end{array}$$ 를 쓰세요.`);
    }
  }

  if (item.responseKind === 'multiple-choice') {
    const choices = item.choices ?? [];
    if (requireFiveChoices && choices.length !== 5) issues.push('객관식은 수능 형식대로 보기 5개여야 합니다.');
    if (choices.some((c, idx) => c.id !== String(idx + 1))) issues.push('보기 id는 "1"부터 차례대로여야 합니다.');
    if (choices.some(c => /^\s*(?:[①-⑤]|\(?[1-5]\)|[1-5][.)])\s/.test(c.text))) {
      issues.push('보기 텍스트 앞에 번호(①, 1. 등)를 붙이지 마세요.');
    }
  }

  if (item.responseKind === 'multiple-choice' && (item.prompt.match(/[①-⑤]/g) ?? []).length >= 3) {
    issues.push('문제 지문 안에 보기(①~⑤)를 다시 적지 마세요. 보기는 choices에만 둡니다.');
  }

  // Figure reference without visual
  const hasVisual = Boolean(item.figure) || Boolean(illustrationPlan?.needed) || Boolean(item.illustration);
  if (!hasVisual && FIGURE_REFERENCE_RE.test(item.prompt)) {
    issues.push('발문이 그림을 가리키는데 figure와 illustrationPlan이 모두 비어 있습니다. 그림을 넣거나 발문에서 그림 언급을 빼세요.');
  }

  // Deterministic answer leak check on figure labels / illustration alt
  const ansNum = standaloneAnswerNumber(item);
  if (ansNum !== null) {
    const stated = numbersIn([item.prompt, ...(item.box?.items ?? [])].join('\n'));
    if (!stated.has(ansNum)) {
      if (item.figure) {
        const figTexts = [item.figure.caption, ...item.figure.items.map(i => i.text)].filter(Boolean);
        if (figTexts.some(t => numbersIn(t).has(ansNum))) {
          issues.push(`figure의 caption 또는 라벨에 정답 수치(${ansNum})가 노출되었습니다. 구하는 값은 x로 표시하세요.`);
        }
      }
      if (illustrationPlan?.alt && numbersIn(illustrationPlan.alt).has(ansNum)) {
        issues.push(`illustrationPlan.alt에 정답 수치(${ansNum})가 노출되었습니다.`);
      }
      if (illustrationPlan?.allowedText && numbersIn(illustrationPlan.allowedText).has(ansNum)) {
        issues.push(`illustrationPlan.allowedText에 정답 수치(${ansNum})가 노출되었습니다.`);
      }
    }
  }

  return [...new Set(issues)];
}

export function cleanAlt(value) {
  const s = cleanLine(value ?? '', 10_000, '그림 설명', false).replace(/\s+/g, ' ');
  if (!s || RAW_TAG.test(s)) return '문제 상황을 나타낸 흑백 선화 삽화';
  return s.length > WIRE.altChars ? `${s.slice(0, WIRE.altChars - 1)}…` : s;
}
