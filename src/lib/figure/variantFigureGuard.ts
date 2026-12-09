/**
 * 동형문제 그림이 정답을 드러내는지(결정적 검사). 그림 엔진의 검사(gateFigure)는 「적은 수가 그림과 맞는지」만 보고 정답과는
 * 견주지 않는다 — 정답과 같은 길이 글자 "4"·설명 「PT의 길이는 4이다」도 통과한다(11/20 독립 리뷰). 서버(activity-ai)와 화면이
 * 같은 규칙으로 그림을 버린다. 맥미니 작업기의 같은 검사는 tools/local-item-worker/figure-policy.mjs answerLeakIssue.
 *
 * 규칙: 그림의 글자(설명·점 이름표·함수 이름표·요소 글자) 안에 정답이 있으면 드러낸 것이다. 단, 그 값이 발문에 이미 주어졌으면
 * (주어진 값) 괜찮다. 수는 값으로(6 = 6.0), 식·글은 공백·LaTeX 을 걷어 낸 글자로 견준다.
 */
import type { FigureSpec } from './spec.ts';
import type { ReconstructedItem } from '../../types/domain.ts';

/**
 * 글 안의 수. 글자나 역슬래시에 바로 붙은 자리에서는 수를 시작하지 않는다(x2, \frac12 …). 정규식 뒤돌아보기(lookbehind)로 쓰면 16.4 전
 * Safari(오래된 학교 iPad)가 이 모듈을 읽지 못해 「내 오답노트」 화면이 통째로 열리지 않는다 — 그래서 앞 글자를 직접 본다.
 */
const NUMBER_AT = /-?\d+(?:\.\d+)?/y;
const GLUED = /[A-Za-z\\]/;
export function numberTokens(text: string): string[] {
  const found: string[] = [];
  for (let index = 0; index < text.length;) {
    if (index === 0 || !GLUED.test(text[index - 1])) {
      NUMBER_AT.lastIndex = index;
      const match = NUMBER_AT.exec(text);
      if (match) { found.push(match[0]); index += match[0].length; continue; }
    }
    index += 1;
  }
  return found;
}
/** LaTeX·공백·단위를 걷어 낸 비교용 글자. */
export function plainMath(text: string): string {
  return String(text ?? '')
    .replace(/\$/g, '')
    .replace(/\\(?:mathrm|text|textrm|operatorname)\s*\{([^}]*)\}/g, '$1')
    .replace(/\\(?:,|;|!|:|quad|qquad|left|right)/g, '')
    .replace(/\^\s*\{?\\circ\}?/g, '°')
    .replace(/\\(?:cdot|times)/g, '×')
    .replace(/\\sqrt/g, '√')
    .replace(/\\frac\s*\{([^}]*)\}\s*\{([^}]*)\}/g, '($1)/($2)')
    .replace(/[{}\s]/g, '')
    .replace(/(?:cm|㎝|㎠|cm\^2|개|명|원|점|도)$/u, '')
    .toLowerCase();
}
const numbersIn = (text: string) => new Set(numberTokens(plainMath(text)).map(value => String(Number(value))));

/** 정답으로 견줄 값들: 대표 정답·인정 답안·객관식이면 정답 보기의 글. */
function answerForms(question: Pick<ReconstructedItem, 'answer' | 'choices'>): string[] {
  const forms = [question.answer?.canonical ?? '', ...(question.answer?.acceptable ?? [])];
  const choice = question.answer?.choiceId ? question.choices?.find(item => item.id === question.answer.choiceId) : undefined;
  if (choice) forms.push(choice.text);
  return forms.map(plainMath).filter(Boolean);
}

/** 그림에 적히는 모든 글자. */
function figureTexts(figure: FigureSpec): string[] {
  return [figure.caption, ...figure.points.map(point => point.label), ...figure.functions.map(fn => fn.label), ...figure.items.map(item => item.text)]
    .filter((text): text is string => typeof text === 'string' && text.trim().length > 0);
}

/** 그림이 정답을 드러내면 그 까닭(문장), 아니면 null. */
export function figureRevealsAnswer(figure: FigureSpec, question: Pick<ReconstructedItem, 'answer' | 'choices' | 'prompt'>): string | null {
  const prompt = plainMath(question.prompt);
  const givenNumbers = numbersIn(question.prompt);
  const texts = figureTexts(figure);
  for (const form of answerForms(question)) {
    if (/^-?\d+(?:\.\d+)?$/.test(form)) {
      const value = String(Number(form));
      if (givenNumbers.has(value)) continue;
      if (texts.some(text => numbersIn(text).has(value))) return `그림에 정답과 같은 수 ${value}이(가) 적혀 있다.`;
      continue;
    }
    // 식·글 정답(예: y=2x+1, √3, (1)/(6)): 두 글자 이상이고 발문에 없는데 그림 글자에 들어 있으면 드러낸 것이다.
    if (form.length < 2 || prompt.includes(form)) continue;
    if (texts.some(text => plainMath(text).includes(form))) return `그림에 정답(${form})이 적혀 있다.`;
  }
  return null;
}
