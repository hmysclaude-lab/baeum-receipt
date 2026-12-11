/**
 * 동형문제 그림 및 학생용 영수증 텍스트가 정답을 드러내는지 결정적으로 검사한다.
 * Fable 5.2 XHigh 감사 반영(M7, M8, M13, M14, M15, M16):
 * - 배정식(`x = 4`), 단위(`4 m`, `60^\circ`, `12개`), 유니코드 마이너스(`−3`), 천단위 쉼표(`1,200`), 단순 분수(`1/2` == `\frac{1}{2}`) 지원
 * - 공백 제거 전 숫자 토큰화(`AB 5cm` -> `5` 포착)
 * - 발문의 지수/첨자(`cm^2`, `x_2`) 숫자는 주어진 수에서 제외(`cm^2`가 정답 `2`를 숨기지 못하도록)
 * - 객관식(choices + choiceId)에서는 정답 보기 텍스트만 검사(선택지 번호 `3`이 `A(3, 1)`을 오탐하지 않도록)
 * - `assertStudentSafeSnapshot`으로 hint·figureText·lookHere·questions·strategies까지 결정적 검사
 *
 * 2026-12-11 (맞는 그림이 "정답 노출"로 빠지던 두 경우. tests/figureGuard.test.ts가 고치기 전 파일에서 실패함을 확인):
 * - 그림 글자의 올려 쓴 수·내려 쓴 수(`y=x^2-4x+3`의 2, `x_1`의 1, `cm^2`의 2)를 줄 위의 수와 똑같이 세었다. 발문의
 *   지수는 주어진 수에서 빼면서(위 셋째 줄) 그림의 지수는 세었으므로, 정답이 2인 이차함수 문항은 함수식을 적은
 *   그림(함수 이름표·caption)마다 빠졌다. 이제 그림 글자의 수를 자리로 나눈다.
 *     · 줄 위의 수: 예전 그대로다. 발문·조건의 줄 위에 같은 수가 없으면 노출이다.
 *     · 지수: 발문·조건이 같은 지수를 주었거나(`x^2`) 말로 주었을 때(이차·제곱·포물선)만 주어진 것으로 본다.
 *       `x의 n제곱`은 거듭제곱의 지수가 구할 값이므로 2를 준 것이 아니다.
 *       주지 않은 지수가 정답과 같으면(`y=x^n`의 n을 묻는데 그림에 `y=x^3`) 여전히 노출이다.
 *     · 첨자(`x_1`: 이름의 번호)와 단위의 지수(`cm^2`)는 값이 아니므로 세지 않는다.
 * - (가)(나) 조건·<보기> 상자에 주어진 수와 식을 "주어진 것"으로 치지 않아, 정답이 조건에 적힌 수와 같으면 그 수를
 *   적은 그림을 뺐다. `question.box`(선택)를 받아 발문과 함께 주어진 것으로 읽는다. 호출 모양은 그대로다.
 */
import type { FigureSpec } from './spec.ts';
import type { ExamBox, ReceiptSnapshot, ReconstructedItem } from '../../types/domain.ts';

const NUMBER_AT = /\d+(?:\.\d+)?/y;
const BINARY_MINUS_BEFORE = /[0-9A-Za-z)\]}°πθα-ω]/;
const GLUED = /[A-Za-z\\]/;

function prevNonSpaceChar(text: string, index: number): string {
  for (let i = index - 1; i >= 0; i--) {
    if (!/\s/.test(text[i])) return text[i];
  }
  return '';
}

function stripThousandsCommas(text: string): string {
  let s = text;
  while (/(\d),(\d{3})(?!\d)/.test(s)) {
    s = s.replace(/(\d),(\d{3})(?!\d)/g, '$1$2');
  }
  return s;
}

function normalizeMathForTokens(text: string): string {
  return stripThousandsCommas(
    String(text ?? '')
      .replace(/\$/g, ' ')
      .replace(/[−–—]/g, '-')
      .replace(/²/g, '^2')
      .replace(/³/g, '^3')
      .replace(/⁴/g, '^4')
      .replace(/-\s*\\(?:d|t)?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, ' -($1)/($2) ')
      .replace(/\\(?:d|t)?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, ' ($1)/($2) ')
      .replace(/\\(?:mathrm|text|textrm|operatorname)\s*\{([^}]*)\}/g, ' $1 ')
      .replace(/\\(?:,|;|!|:|quad|qquad|left|right)/g, ' ')
      .replace(/\^\s*\{?\\circ\}?/g, '°'),
  );
}

/**
 * 글 안의 수 토큰을 추출한다(공백 제거 전 실행하여 `AB 5cm`에서도 `5`를 정확히 포착).
 * 이항 뺄셈(`y=x^2-4x+3`·`y = x^2 - 4x + 3`)과 단항 음수(`-4`, `x=-4`, `P(-4, 0)`)를 일관되게 구분한다.
 * Lookbehind 없이 앞 글자 직접 검사(Safari <16.4 호환).
 */
export function numberTokens(text: string, options?: { ignoreScripts?: boolean }): string[] {
  const norm = normalizeMathForTokens(text);
  const found: string[] = [];
  for (let index = 0; index < norm.length;) {
    // When ignoreScripts is true, skip entire `^{...}` / `_{...}` groups (e.g. `10^{12}`, `cm^{2}`)
    if (options?.ignoreScripts && (norm[index] === '^' || norm[index] === '_')) {
      if (norm[index + 1] === '{') {
        const close = norm.indexOf('}', index + 2);
        if (close > index + 1) {
          index = close + 1;
          continue;
        }
      }
      index += 2;
      continue;
    }
    if (norm[index] === '-') {
      if (index + 1 < norm.length && /\d/.test(norm[index + 1])) {
        const prevNonSpace = prevNonSpaceChar(norm, index);
        if (!prevNonSpace || !BINARY_MINUS_BEFORE.test(prevNonSpace)) {
          NUMBER_AT.lastIndex = index + 1;
          const match = NUMBER_AT.exec(norm);
          if (match) {
            found.push(`-${match[0]}`);
            index = index + 1 + match[0].length;
            continue;
          }
        }
      }
      index += 1;
      continue;
    }
    const prev = index > 0 ? norm[index - 1] : '';
    if (index === 0 || !GLUED.test(prev)) {
      NUMBER_AT.lastIndex = index;
      const match = NUMBER_AT.exec(norm);
      if (match) {
        found.push(match[0]);
        index += match[0].length;
        continue;
      }
    }
    index += 1;
  }
  return found;
}

/** 텍스트 속 단순 분수(a/b, -a/b, (a)/(b), -(a)/(b))의 소수 근사값 문자열 집합 추출 */
function fractionValuesIn(text: string): Set<string> {
  const norm = normalizeMathForTokens(text);
  const out = new Set<string>();
  const re = /(-?)\(?(-?\d+(?:\.\d+)?)\)?\s*\/\s*\(?(-?\d+(?:\.\d+)?)\)?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(norm)) !== null) {
    let sign = 1;
    let a = Number(m[2]);
    const b = Number(m[3]);
    if (m[1] === '-') {
      const prevNonSpace = prevNonSpaceChar(norm, m.index);
      if (!prevNonSpace || !BINARY_MINUS_BEFORE.test(prevNonSpace)) sign = -1;
    } else if (m[2].startsWith('-') && norm[m.index] === '-') {
      const prevNonSpace = prevNonSpaceChar(norm, m.index);
      if (prevNonSpace && BINARY_MINUS_BEFORE.test(prevNonSpace)) a = Math.abs(a);
    }
    if (Number.isFinite(a) && Number.isFinite(b) && b !== 0) {
      out.add(String(Number(((sign * a) / b).toPrecision(12))));
    }
  }
  return out;
}

/** LaTeX·공백·단위를 걷어 낸 비교용 글자. */
export function plainMath(text: string): string {
  let s = stripThousandsCommas(String(text ?? ''))
    .replace(/\$/g, '')
    .replace(/[−–—]/g, '-')
    .replace(/\\(?:d|t)frac/g, '\\frac')
    .replace(/\\pi(?![A-Za-z])/g, 'π')
    .replace(/\^\s*\{?\\circ\}?/g, '°')
    .replace(/\\(?:cdot|times)(?![A-Za-z])/g, '×')
    .replace(/\\(?:mathrm|text|textrm|operatorname)\s*\{([^}]*)\}/g, '$1')
    .replace(/\\(?:,|;|!|:|quad|qquad|left|right)/g, '')
    .replace(/²/g, '^2')
    .replace(/³/g, '^3')
    .replace(/⁴/g, '^4');
  // Inside-out: expand nested \sqrt{...} and \frac{...}{...} so \frac{\sqrt{3}}{2} matches √3/2
  for (let round = 0; round < 4; round++) {
    const before = s;
    s = s
      .replace(/\\sqrt\s*\{([^{}]*)\}/g, (_, body: string) => {
        const b = body.trim();
        return /^(?:\d+(?:\.\d+)?|[A-Za-zα-ωπθ])$/.test(b) ? `√${b}` : `√(${b})`;
      })
      .replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, '($1)/($2)')
      .replace(/\\frac\s*(\d)\s*(\d)/g, '$1/$2');
    if (s === before) break;
  }
  return s
    .replace(/\\sqrt/g, '√')
    .replace(/[{}\s]/g, '')
    .replace(/\(([0-9.√a-zα-ωπθ]+)\)\//gi, '$1/')
    .replace(/\/\(([0-9]+(?:\.[0-9]+)?|[a-zα-ωπθ]|√[0-9]+(?:\.[0-9]+)?)\)/gi, '/$1')
    .replace(/(?:cm\^2|m\^2|km\^2|mm\^2|cm\^3|m\^3|cm|mm|km|m|kg|g|mL|L|㎝|㎠|㎡|°|%|개|명|원|점|도|초|분|시간|배|권|자루|송이|마리|살|쪽|번)$/iu, '')
    .toLowerCase();
}

/** 배정식 접두사(`x=4`, `답:4`)와 단위를 제거해 비교용 정답 형태를 정규화 */
function normalizeAnswerForm(raw: string): { form: string; numericValue: string | null } {
  let f = plainMath(raw);
  // Strip single assignment prefix like `x=4` or `y=-3` or `답:12`
  if (/^[a-z가-힣]+[:=]/.test(f) && (f.match(/=/g) || []).length <= 1) {
    f = f.replace(/^[a-z가-힣]+[:=]/, '');
  }
  f = f.replace(/(?:cm\^2|m\^2|km\^2|mm\^2|cm\^3|m\^3|cm|mm|km|m|kg|g|ml|l|㎝|㎠|㎡|°|%|개|명|원|점|도|초|분|시간|배|권|자루|송이|마리|살|쪽|번)$/iu, '');
  if (!f) return { form: '', numericValue: null };
  if (/^-?\d+(?:\.\d+)?$/.test(f)) {
    return { form: f, numericValue: String(Number(f)) };
  }
  const fracMatch = /^(-?)\(?(-?\d+(?:\.\d+)?)\)?\/\(?(-?\d+(?:\.\d+)?)\)?$/.exec(f);
  if (fracMatch) {
    const sign = fracMatch[1] === '-' ? -1 : 1;
    const a = Number(fracMatch[2]);
    const b = Number(fracMatch[3]);
    if (Number.isFinite(a) && Number.isFinite(b) && b !== 0) {
      return { form: f, numericValue: String(Number(((sign * a) / b).toPrecision(12))) };
    }
  }
  return { form: f, numericValue: null };
}

/**
 * 정규화된 수식 문자열의 경계 포함 검사: 앞뒤 숫자·근호 경계를 확인해
 * `√2`가 `√20`·`3√2`와 충돌하거나 `2x+1`이 `2x+10`·`12x+1`과 충돌하는 오탐·미탐을 막는다.
 */
function containsMathForm(haystack: string, form: string): boolean {
  if (!form || !haystack) return false;
  const startsMathAtom = /^[0-9√πa-zα-ωθ]/i.test(form);
  const endsDigit = /[0-9]$/.test(form);
  const endsLetter = /[a-z]$/i.test(form);
  let from = 0;
  while (from <= haystack.length - form.length) {
    const idx = haystack.indexOf(form, from);
    if (idx < 0) return false;
    const before = idx > 0 ? haystack[idx - 1] : '';
    const after = idx + form.length < haystack.length ? haystack[idx + form.length] : '';
    const badBefore = startsMathAtom && /[0-9.√]/.test(before);
    const badAfter = (endsDigit && /[0-9.]/.test(after)) || (endsLetter && /[a-z]/i.test(after));
    if (!badBefore && !badAfter) return true;
    from = idx + 1;
  }
  return false;
}

function numericValuesIn(text: string, options?: { ignoreScripts?: boolean }): Set<string> {
  const vals = new Set<string>();
  for (const tok of numberTokens(text, options)) {
    const n = Number(tok);
    if (Number.isFinite(n)) vals.add(String(Number(n.toPrecision(12))));
  }
  for (const fv of fractionValuesIn(text)) vals.add(fv);
  return vals;
}

const valueKey = (token: string): string | null => {
  const n = Number(token);
  return Number.isFinite(n) ? String(Number(n.toPrecision(12))) : null;
};
const UNIT_BEFORE = /(?:^|[^A-Za-z])(?:cm|mm|km|m)\s*$|\/\s*(?:s|h)\s*$/;

/**
 * 그림 글자 한 줄의 수를 자리로 나눈다: 줄 위의 수(`base`)와 올려 쓴 수(`raised`: x^2의 2).
 * 그림 글자는 평문 표기라 `^`·`_` 뒤의 수 전체가 지수·첨자다(`x^10`의 10). 첨자와 단위 지수(cm^2)는 값이 아니다.
 */
function labelNumbers(text: string): { base: Set<string>; raised: Set<string> } {
  const norm = normalizeMathForTokens(text);
  const raised = new Set<string>();
  let line = '';
  let last = 0;
  const script = /([\^_])\s*(?:\{([^{}]*)\}|([-+]?\d+(?:\.\d+)?)|([^\s]))/g;
  let m: RegExpExecArray | null;
  while ((m = script.exec(norm)) !== null) {
    const before = norm.slice(last, m.index);
    line += `${before} `;
    last = m.index + m[0].length;
    if (m[1] === '_' || UNIT_BEFORE.test(norm.slice(0, m.index))) continue;
    for (const token of numberTokens(m[2] ?? m[3] ?? m[4] ?? '')) {
      const key = valueKey(token);
      if (key !== null) raised.add(key);
    }
  }
  line += norm.slice(last);
  return { base: numericValuesIn(line), raised };
}

/**
 * 발문·조건이 지수로 준 수: `x^2`, `x^{10}`(LaTeX이라 중괄호 없는 지수는 한 글자), 그리고 말로 준 차수(이차·제곱·포물선 → 2).
 * 단위의 지수(cm^2)는 준 것이 아니다.
 */
function givenExponents(text: string): Set<string> {
  const norm = normalizeMathForTokens(text);
  const out = new Set<string>();
  const script = /\^\s*(?:\{([^{}]*)\}|([^\s]))/g;
  let m: RegExpExecArray | null;
  while ((m = script.exec(norm)) !== null) {
    if (UNIT_BEFORE.test(norm.slice(0, m.index))) continue;
    for (const token of numberTokens(m[1] ?? m[2] ?? '')) {
      const key = valueKey(token);
      if (key !== null) out.add(key);
    }
  }
  // `x의 n제곱`: the power is the unknown, not a degree the problem gives. 거듭제곱 is general exponentiation. 세제곱·네제곱 give 3 and 4, not 2.
  const words = norm.replace(/거듭\s*제곱|[A-Za-z]\s*(?:세|네)?제곱/g, ' ');
  if (/이차|(?:^|[^세네듭])제곱|포물선/.test(words)) out.add('2');
  if (/삼차|세제곱/.test(words)) out.add('3');
  if (/사차|네제곱/.test(words)) out.add('4');
  return out;
}

/** 정답으로 견줄 값들: 객관식이면 정답 보기 텍스트 우선(선택지 번호 오탐 방지), 단답형이면 대표 정답·인정 답안. */
function extractAnswerForms(question: Pick<ReconstructedItem, 'answer' | 'choices'>): Array<{ form: string; numericValue: string | null }> {
  const hasMcChoice = Boolean(
    question.answer?.choiceId &&
      Array.isArray(question.choices) &&
      question.choices.length > 0,
  );
  const rawList: string[] = [];
  if (hasMcChoice) {
    const choice = question.choices!.find((item) => item.id === question.answer.choiceId);
    if (choice?.text) rawList.push(choice.text);
    // Only include canonical if it isn't just the choice id itself
    if (question.answer?.canonical && plainMath(question.answer.canonical) !== plainMath(question.answer.choiceId || '')) {
      rawList.push(question.answer.canonical);
    }
  } else {
    if (question.answer?.canonical) rawList.push(question.answer.canonical);
    for (const acc of question.answer?.acceptable ?? []) rawList.push(acc);
  }
  return rawList.map(normalizeAnswerForm).filter((entry) => Boolean(entry.form));
}

/** 그림에 적히는 모든 글자 및 수직/수평선 기준 수치. */
function figureRenderedTexts(figure: FigureSpec): string[] {
  const texts: string[] = [];
  if (typeof figure.caption === 'string' && figure.caption.trim()) texts.push(figure.caption);
  for (const point of Array.isArray(figure.points) ? figure.points : []) {
    if (typeof point?.label === 'string' && point.label.trim()) texts.push(point.label);
  }
  for (const fn of Array.isArray(figure.functions) ? figure.functions : []) {
    if (typeof fn?.label === 'string' && fn.label.trim()) texts.push(fn.label);
  }
  for (const item of Array.isArray(figure.items) ? figure.items : []) {
    if (typeof item?.text === 'string' && item.text.trim()) texts.push(item.text);
    if ((item?.type === 'hline' || item?.type === 'vline') && Array.isArray(item.values)) {
      for (const v of item.values) {
        if (typeof v === 'number' && Number.isFinite(v)) texts.push(String(v));
      }
    }
  }
  return texts;
}

/** 같은 점에 붙은 vguide·hguide 쌍이 정답 좌표 `(a, b)`를 나누어 적었는지 검사한다. */
function splitGuidesRevealCoordPair(figure: FigureSpec, form: string): boolean {
  const pair = /^\(([^(),]+),([^(),]+)\)$/.exec(form);
  if (!pair) return false;
  const xAns = normalizeAnswerForm(pair[1]);
  const yAns = normalizeAnswerForm(pair[2]);
  if (!xAns.form || !yAns.form) return false;
  const matchesCoord = (text: string, expected: { form: string; numericValue: string | null }) => {
    if (expected.numericValue !== null) return labelNumbers(text).base.has(expected.numericValue);
    return containsMathForm(plainMath(text), expected.form);
  };
  const vguides = new Map<string, string[]>();
  const hguides = new Map<string, string[]>();
  for (const item of Array.isArray(figure.items) ? figure.items : []) {
    if ((item?.type !== 'vguide' && item?.type !== 'hguide') || typeof item.text !== 'string' || !item.text.trim()) continue;
    const ref = Array.isArray(item.refs) && typeof item.refs[0] === 'string' ? item.refs[0] : '';
    if (!ref) continue;
    const map = item.type === 'vguide' ? vguides : hguides;
    map.set(ref, [...(map.get(ref) ?? []), item.text]);
  }
  for (const [ref, xs] of vguides) {
    const ys = hguides.get(ref);
    if (!ys) continue;
    if (xs.some((t) => matchesCoord(t, xAns)) && ys.some((t) => matchesCoord(t, yAns))) return true;
  }
  return false;
}

/**
 * 그림이 정답을 드러내면 그 까닭(문장), 아니면 null. 예외 발생 시 안전하게 노출로 간주한다.
 * `question.box`(선택): (가)(나) 조건·<보기>. 발문과 마찬가지로 "주어진 것"이다.
 */
export function figureRevealsAnswer(
  figure: FigureSpec,
  question: Pick<ReconstructedItem, 'answer' | 'choices' | 'prompt'> & { box?: ExamBox | null },
): string | null {
  try {
    const boxItems = Array.isArray(question.box?.items) ? question.box.items.filter((item): item is string => typeof item === 'string') : [];
    const givenSource = [question.prompt, ...boxItems].join(' ');
    const promptPlain = plainMath(givenSource);
    // Ignore digits in exponents/subscripts (`cm^2`, `x_2`) when collecting given numbers from the prompt
    const givenNumbers = numericValuesIn(givenSource, { ignoreScripts: true });
    const givenRaised = givenExponents(givenSource);
    const texts = figureRenderedTexts(figure);
    const numbers = texts.map(labelNumbers);
    for (const { form, numericValue } of extractAnswerForms(question)) {
      if (numericValue !== null) {
        if (givenNumbers.has(numericValue)) continue;
        // On the line: a leak, as before. Raised (an exponent): a leak unless the problem gives that exponent.
        if (numbers.some((n) => n.base.has(numericValue) || (n.raised.has(numericValue) && !givenRaised.has(numericValue)))) {
          return `그림에 정답과 같은 수 ${form}이(가) 적혀 있다.`;
        }
        continue;
      }
      if (form.length < 2 || containsMathForm(promptPlain, form)) continue;
      if (texts.some((text) => containsMathForm(plainMath(text), form)) || splitGuidesRevealCoordPair(figure, form)) {
        return `그림에 정답(${form})이 적혀 있다.`;
      }
    }
    return null;
  } catch {
    return '그림 정답 노출 검사 중 예외가 발생해 그림을 자동 제외했다.';
  }
}

/**
 * 학생용 영수증 스냅샷의 모든 노출 문자열(힌트·텍스트 도형·한마디·질문·전략·그림)에
 * 교사용 정답이 직접 노출되지 않았는지 결정적으로 검사한다(M8).
 */
export function assertStudentSafeSnapshot(
  snapshot: ReceiptSnapshot,
  rawAnswers: string[],
  promptText = '',
): string | null {
  try {
    const normalizedAnswers = rawAnswers
      .filter((s) => typeof s === 'string' && s.trim().length > 0)
      .map(normalizeAnswerForm)
      .filter((entry) => Boolean(entry.form));
    if (!normalizedAnswers.length) return null;

    // The problem itself (stem and its (가)(나) / <보기> box) is given, not leaked.
    const givenSource = [
      promptText,
      snapshot.problemText || '',
      snapshot.reconstructedItem?.prompt || '',
      ...(snapshot.reconstructedItem?.box?.items ?? []),
    ].join(' ');
    const givenPlain = plainMath(givenSource);
    const givenNumbers = numericValuesIn(givenSource, { ignoreScripts: true });

    const targets: Array<{ label: string; text: string }> = [];
    if (snapshot.lookHere?.text) targets.push({ label: '학생 한마디', text: snapshot.lookHere.text });
    for (const p of snapshot.prereqs || []) {
      if (p.detail) targets.push({ label: '선수 개념 설명', text: p.detail });
    }
    for (const q of snapshot.questions || []) {
      if (q.text) targets.push({ label: '학생 질문', text: q.text });
    }
    for (const s of snapshot.strategies || []) {
      if (s.how) targets.push({ label: '해결 전략', text: s.how });
    }
    if (snapshot.reconstructedItem?.hint) {
      targets.push({ label: '실마리(힌트)', text: snapshot.reconstructedItem.hint });
    }
    if (snapshot.reconstructedItem?.figureText) {
      targets.push({ label: '도형 텍스트 설명', text: snapshot.reconstructedItem.figureText });
    }

    for (const { form, numericValue } of normalizedAnswers) {
      if (numericValue !== null) {
        if (givenNumbers.has(numericValue)) continue;
        // For small integers (-2..2), still catch explicit answer phrasing (`답은 2`, `정답: 1`, `= 2`)
        const isSmallInt = /^-?[0-2]$/.test(numericValue);
        const explicitSmallRe = isSmallInt
          ? new RegExp(`(?:정답|답|값|=|은|는)\\s*[:=]?\\s*${numericValue.replace('-', '[-−]')}(?![0-9])`)
          : null;
        for (const t of targets) {
          if (isSmallInt && t.label !== '도형 텍스트 설명') {
            if (explicitSmallRe && explicitSmallRe.test(t.text)) {
              return `${t.label}에 정답 값(${form})이 직접 노출되어 있을 수 있습니다.`;
            }
            continue;
          }
          if (numericValuesIn(t.text).has(numericValue)) {
            return `${t.label}에 정답 값(${form})이 포함되어 있을 수 있습니다.`;
          }
        }
        continue;
      }
      if (form.length < 3 || containsMathForm(givenPlain, form)) continue;
      for (const t of targets) {
        if (containsMathForm(plainMath(t.text), form)) {
          return `${t.label}에 정답 식(${form})이 포함되어 있을 수 있습니다.`;
        }
      }
    }

    if (snapshot.reconstructedItem?.figure) {
      const figLeak = figureRevealsAnswer(snapshot.reconstructedItem.figure, {
        prompt: snapshot.reconstructedItem.prompt,
        box: snapshot.reconstructedItem.box,
        choices: snapshot.reconstructedItem.choices,
        answer: { canonical: rawAnswers[0] || '', acceptable: rawAnswers.slice(1) },
      });
      if (figLeak) return figLeak;
    }

    return null;
  } catch {
    return '학생 영수증 안전 검사 중 예외가 발생했습니다.';
  }
}
