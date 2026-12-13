import { useId, type ReactNode } from 'react';
import type { ExamBox, ExamPoints } from '../../types/domain.ts';
import type { FigureSpec } from '../../lib/figure/spec.ts';
import type { ItemIllustration, PublicItemIllustration } from '../../lib/illustration/types.ts';
import { BaeumFigureView } from '../figure/BaeumFigureView.tsx';
import { IllustrationImage } from '../figure/IllustrationImage.tsx';
import { MathText } from '../MathText.tsx';

/**
 * One problem laid out like a 수능 exam item: number, stem with [배점], the (가)(나) / <보기> box, the figure,
 * and ①~⑤. Used for the core problem and for variants, on every screen (teacher, student receipt and pad,
 * issuing window and print), so a problem looks the same wherever it is read.
 */

export interface ExamItemContent {
  stem: string;
  box?: ExamBox | null;
  figure?: FigureSpec | null;
  figurePresentation?: unknown;
  /** CSAT-style monochrome textbook illustration. Shown only when there is no figure. */
  illustration?: ItemIllustration | PublicItemIllustration | null;
  /** Words for a figure that cannot be drawn. Shown only when there is no figure or illustration. */
  figureText?: string;
  choices?: ReadonlyArray<{ id: string; text: string }>;
}

export interface ExamItemProps extends ExamItemContent {
  /** "17" → 「17.」. Leave out for a single problem. */
  number?: number | string;
  points?: ExamPoints | null;
  /**
   * `print` (default): the choices are part of the printed item. `none`: the screen draws its own answer area
   * (for example interactive `ExamChoices`) as `children`.
   */
  choiceMode?: 'print' | 'none';
  /** Drawn under the item, inside its frame (answer area, buttons). */
  children?: ReactNode;
  /** Narrow layout for phones and the pad header. */
  compact?: boolean;
  className?: string;
  /** Accessible name of the item, e.g. "재구성 문항". */
  label?: string;
}

export const CHOICE_MARKS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'] as const;
const CONDITION_MARKS = ['(가)', '(나)', '(다)', '(라)', '(마)', '(바)'] as const;
const STATEMENT_MARKS = ['ㄱ.', 'ㄴ.', 'ㄷ.', 'ㄹ.', 'ㅁ.', 'ㅂ.'] as const;

/** ① for the first choice, whatever its id. */
export function choiceMark(index: number): string {
  return CHOICE_MARKS[index] ?? `(${index + 1})`;
}

/** Roughly how wide a choice reads: LaTeX commands and braces do not count. */
function visibleLength(text: string): number {
  return text
    .replace(/\\[a-zA-Z]+/g, 'x')
    .replace(/[{}$^_\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim().length;
}

/** 5 in a row when short (수능 numeric choices), 3 + 2 when medium, one per line when long. */
export function choiceLayout(choices: ReadonlyArray<{ text: string }>): 'row' | 'split' | 'list' {
  const longest = choices.reduce((max, c) => Math.max(max, visibleLength(c.text)), 0);
  if (longest <= 9) return 'row';
  if (longest <= 22) return 'split';
  return 'list';
}

/**
 * A problem read from a photo keeps its ①~⑤ inside the text. This splits them off so they are laid out under
 * the figure like printed choices instead of as lines above it. Strict, so a sentence that merely mentions ① is
 * left alone: at least four marks in order starting at ①, nothing but choices after ①, each choice one short
 * line, and ① not inside $…$. Anything else comes back whole.
 */
export function splitStemChoices(text: string): { stem: string; choices: Array<{ id: string; text: string }> } {
  const whole = { stem: text, choices: [] as Array<{ id: string; text: string }> };
  const first = text.indexOf(CHOICE_MARKS[0]);
  if (first <= 0) return whole;
  const stem = text.slice(0, first).trimEnd();
  if (!stem.trim()) return whole;
  if ((stem.match(/(?<!\\)\$/g) ?? []).length % 2 === 1) return whole;
  const choices: Array<{ id: string; text: string }> = [];
  let rest = text.slice(first);
  for (let i = 0; i < CHOICE_MARKS.length; i += 1) {
    const next = i + 1 < CHOICE_MARKS.length ? rest.indexOf(CHOICE_MARKS[i + 1]) : -1;
    const body = (next === -1 ? rest.slice(1) : rest.slice(1, next)).trim();
    if (!body || body.length > 80 || body.includes('\n') || CHOICE_MARKS.some((m) => body.includes(m))) return whole;
    choices.push({ id: String(i + 1), text: body });
    if (next === -1) break;
    rest = rest.slice(next);
  }
  return choices.length >= 4 ? { stem, choices } : whole;
}

export function ExamBoxView({ box }: { box: ExamBox }) {
  const items = box.items.map((t) => t.trim()).filter(Boolean);
  if (!items.length) return null;
  const marks = box.kind === 'statements' ? STATEMENT_MARKS : CONDITION_MARKS;
  return (
    <div className={`exam-box exam-box--${box.kind}`} role="group" aria-label={box.kind === 'statements' ? '보기' : '조건'}>
      {box.kind === 'statements' && (
        <span className="exam-box-title" aria-hidden="true">
          &lt;보 기&gt;
        </span>
      )}
      <ol className="exam-box-list">
        {items.map((text, i) => (
          <li key={i}>
            <span className="exam-box-mark">{marks[i] ?? `${i + 1}.`}</span>
            <MathText text={text} className="exam-box-text" />
          </li>
        ))}
      </ol>
    </div>
  );
}

/** ①~⑤ printed. For interactive choices use `ExamChoices`. */
export function ExamChoicesPrint({ choices }: { choices: ReadonlyArray<{ id: string; text: string }> }) {
  if (!choices.length) return null;
  return (
    <ol className={`exam-choices exam-choices--${choiceLayout(choices)}`} aria-label="선택지">
      {choices.map((c, i) => (
        <li key={c.id || i} className="exam-choice">
          <span className="exam-choice-mark">{choiceMark(i)}</span>
          <MathText text={c.text} className="exam-choice-text" />
        </li>
      ))}
    </ol>
  );
}

export interface ExamChoicesProps {
  choices: ReadonlyArray<{ id: string; text: string }>;
  selectedId?: string | null;
  onSelect?: (id: string) => void;
  /** After checking: the right choice, and the wrong one picked. */
  correctId?: string | null;
  wrongId?: string | null;
  disabled?: boolean;
  /** Accessible name of the group. */
  label?: string;
  /**
   * Marks only (① ② ③ ④ ⑤), for a pad whose sheet already prints the choice texts (contract 5.5): round 44-px
   * buttons named 「1번」…, under the visible label, with a line saying that ink on the paper is not the answer.
   */
  marksOnly?: boolean;
}

/** Under the marks-only answer control: the answer is chosen here, never by ink on the printed choices. */
export const MARKS_ONLY_HELP = '답은 여기서 골라 주세요. 문제지 위에 표시한 것은 필기로만 남아요.';

/** ①~⑤ the student or teacher picks (radio group), laid out like the printed ones. */
export function ExamChoices({ choices, selectedId, onSelect, correctId, wrongId, disabled, label = '답 고르기', marksOnly }: ExamChoicesProps) {
  const ids = useId();
  if (!choices.length) return null;
  if (marksOnly) {
    const labelId = `${ids}-label`;
    const helpId = `${ids}-help`;
    return (
      <div className="exam-marks">
        <p className="exam-marks-label" id={labelId}>
          {label}
        </p>
        <p className="exam-marks-help" id={helpId}>
          {MARKS_ONLY_HELP}
        </p>
        <div className="exam-marks-row" role="radiogroup" aria-labelledby={labelId} aria-describedby={helpId}>
          {choices.map((c, i) => {
            const picked = selectedId === c.id;
            const state = correctId === c.id ? ' is-correct' : wrongId === c.id ? ' is-wrong' : '';
            return (
              <button
                key={c.id || i}
                type="button"
                role="radio"
                aria-checked={picked}
                aria-label={`${i + 1}번`}
                data-choice-id={c.id}
                className={`exam-mark${picked ? ' is-picked' : ''}${state}`}
                disabled={disabled || !onSelect}
                onClick={() => onSelect?.(c.id)}
              >
                <span aria-hidden="true">{choiceMark(i)}</span>
              </button>
            );
          })}
        </div>
      </div>
    );
  }
  return (
    <div className={`exam-choices exam-choices--${choiceLayout(choices)} is-interactive`} role="radiogroup" aria-label={label}>
      {choices.map((c, i) => {
        const picked = selectedId === c.id;
        const state = correctId === c.id ? ' is-correct' : wrongId === c.id ? ' is-wrong' : '';
        return (
          <button
            key={c.id || i}
            type="button"
            role="radio"
            aria-checked={picked}
            data-choice-id={c.id}
            className={`exam-choice${picked ? ' is-picked' : ''}${state}`}
            disabled={disabled || !onSelect}
            onClick={() => onSelect?.(c.id)}
          >
            <span className="exam-choice-mark">{choiceMark(i)}</span>
            <MathText text={c.text} className="exam-choice-text" />
          </button>
        );
      })}
    </div>
  );
}

export function ExamItem({
  stem,
  box,
  figure,
  figurePresentation,
  illustration,
  figureText,
  choices,
  number,
  points,
  choiceMode = 'print',
  children,
  compact,
  className,
  label,
}: ExamItemProps) {
  const words = (figureText || '').trim();
  // Choices written inside the text (a problem read from a photo) are printed under the figure, whatever the
  // mode: they are part of the problem, not this screen's answer area.
  const inText = choices && choices.length > 0 ? null : splitStemChoices(stem);
  const stemText = inText && inText.choices.length > 0 ? inText.stem : stem;
  const printed = choices && choices.length > 0 ? (choiceMode === 'print' ? choices : []) : (inText?.choices ?? []);
  return (
    <section className={`exam-item${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`} aria-label={label}>
      <div className="exam-stem">
        {number !== undefined && number !== '' && <span className="exam-number">{number}.</span>}
        <span className="exam-stem-body">
          <MathText text={stemText} />
          {points ? <span className="exam-points"> [{points}점]</span> : null}
        </span>
      </div>
      {box && box.items.length > 0 && <ExamBoxView box={box} />}
      {figure ? (
        <div className="exam-figure">
          <BaeumFigureView figure={figure} presentation={figurePresentation} fallbackUrl="" caption="" alt={label ? `${label} 그림` : '문제 그림'} />
        </div>
      ) : illustration ? (
        <div className="exam-illustration">
          <IllustrationImage illustration={illustration} />
        </div>
      ) : words ? (
        <pre className="exam-figure-text">{words}</pre>
      ) : null}
      {printed.length > 0 && <ExamChoicesPrint choices={printed} />}
      {children}
    </section>
  );
}
