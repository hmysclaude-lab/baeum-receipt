/**
 * 동형문제 그림 및 학생용 영수증 텍스트가 정답을 드러내는지 결정적으로 검사한다.
 * Fable 5.2 XHigh 감사 반영(M7, M8, M13, M14, M15, M16):
 * - 배정식(`x = 4`), 단위(`4 m`, `60^\circ`, `12개`), 유니코드 마이너스(`−3`), 천단위 쉼표(`1,200`), 단순 분수(`1/2` == `\frac{1}{2}`) 지원
 * - 공백 제거 전 숫자 토큰화(`AB 5cm` -> `5` 포착)
 * - 발문의 지수/첨자(`cm^2`, `x_2`) 숫자는 주어진 수에서 제외(`cm^2`가 정답 `2`를 숨기지 못하도록)
 * - 객관식(choices + choiceId)에서는 정답 보기 텍스트만 검사(선택지 번호 `3`이 `A(3, 1)`을 오탐하지 않도록)
 * - `assertStudentSafeSnapshot`으로 hint·figureText·lookHere·questions·strategies까지 결정적 검사
 */
import type { FigureSpec } from './spec.ts';
import type { ReceiptSnapshot, ReconstructedItem } from '../../types/domain.ts';

const NUMBER_AT = /-?\d+(?:\.\d+)?/y;
const GLUED = /[A-Za-z\\]/;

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
      .replace(/\\(?:d|t)frac\s*\{([^}]*)\}\s*\{([^}]*)\}/g, ' ($1)/($2) ')
      .replace(/\\frac\s*\{([^}]*)\}\s*\{([^}]*)\}/g, ' ($1)/($2) ')
      .replace(/\\(?:mathrm|text|textrm|operatorname)\s*\{([^}]*)\}/g, ' $1 ')
      .replace(/\\(?:,|;|!|:|quad|qquad|left|right)/g, ' ')
      .replace(/\^\s*\{?\\circ\}?/g, '°'),
  );
}

/**
 * 글 안의 수 토큰을 추출한다(공백 제거 전 실행하여 `AB 5cm`에서도 `5`를 정확히 포착).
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

/** 텍스트 속 단순 분수(a/b 또는 (a)/(b))의 소수 근사값 문자열 집합 추출 */
function fractionValuesIn(text: string): Set<string> {
  const norm = normalizeMathForTokens(text);
  const out = new Set<string>();
  const re = /\(?(-?\d+(?:\.\d+)?)\)?\s*\/\s*\(?(-?\d+(?:\.\d+)?)\)?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(norm)) !== null) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (Number.isFinite(a) && Number.isFinite(b) && b !== 0) {
      out.add(String(Number((a / b).toPrecision(12))));
    }
  }
  return out;
}

/** LaTeX·공백·단위를 걷어 낸 비교용 글자. */
export function plainMath(text: string): string {
  return stripThousandsCommas(String(text ?? ''))
    .replace(/\$/g, '')
    .replace(/[−–—]/g, '-')
    .replace(/\\(?:d|t)frac/g, '\\frac')
    .replace(/\\(?:mathrm|text|textrm|operatorname)\s*\{([^}]*)\}/g, '$1')
    .replace(/\\(?:,|;|!|:|quad|qquad|left|right)/g, '')
    .replace(/\^\s*\{?\\circ\}?/g, '°')
    .replace(/\\(?:cdot|times)/g, '×')
    .replace(/\\sqrt/g, '√')
    .replace(/\\frac\s*\{([^}]*)\}\s*\{([^}]*)\}/g, '($1)/($2)')
    .replace(/[{}\s]/g, '')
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
  const fracMatch = /^\(?(-?\d+(?:\.\d+)?)\)?\/\(?(-?\d+(?:\.\d+)?)\)?$/.exec(f);
  if (fracMatch) {
    const a = Number(fracMatch[1]);
    const b = Number(fracMatch[2]);
    if (Number.isFinite(a) && Number.isFinite(b) && b !== 0) {
      return { form: f, numericValue: String(Number((a / b).toPrecision(12))) };
    }
  }
  return { form: f, numericValue: null };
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

/** 그림이 정답을 드러내면 그 까닭(문장), 아니면 null. 예외 발생 시 안전하게 노출로 간주한다. */
export function figureRevealsAnswer(
  figure: FigureSpec,
  question: Pick<ReconstructedItem, 'answer' | 'choices' | 'prompt'>,
): string | null {
  try {
    const promptPlain = plainMath(question.prompt);
    // Ignore digits in exponents/subscripts (`cm^2`, `x_2`) when collecting given numbers from the prompt
    const givenNumbers = numericValuesIn(question.prompt, { ignoreScripts: true });
    const texts = figureRenderedTexts(figure);
    for (const { form, numericValue } of extractAnswerForms(question)) {
      if (numericValue !== null) {
        if (givenNumbers.has(numericValue)) continue;
        if (texts.some((text) => numericValuesIn(text).has(numericValue))) {
          return `그림에 정답과 같은 수 ${form}이(가) 적혀 있다.`;
        }
        continue;
      }
      if (form.length < 2 || promptPlain.includes(form)) continue;
      if (texts.some((text) => plainMath(text).includes(form))) {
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
      if (form.length < 3 || givenPlain.includes(form)) continue;
      for (const t of targets) {
        if (plainMath(t.text).includes(form)) {
          return `${t.label}에 정답 식(${form})이 포함되어 있을 수 있습니다.`;
        }
      }
    }

    if (snapshot.reconstructedItem?.figure) {
      const figLeak = figureRevealsAnswer(snapshot.reconstructedItem.figure, {
        prompt: snapshot.reconstructedItem.prompt,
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
