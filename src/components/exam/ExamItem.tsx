import type { ReactNode } from 'react';
import type { ExamBox, ExamPoints } from '../../types/domain.ts';
import type { FigureSpec } from '../../lib/figure/spec.ts';
import { FigureView } from '../../lib/figure/FigureView.tsx';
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
  /** Words for a figure that cannot be drawn. Shown only when there is no figure. */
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
}

/** ①~⑤ the student or teacher picks (radio group), laid out like the printed ones. */
export function ExamChoices({ choices, selectedId, onSelect, correctId, wrongId, disabled, label = '답 고르기' }: ExamChoicesProps) {
  if (!choices.length) return null;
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
  return (
    <section className={`exam-item${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`} aria-label={label}>
      <div className="exam-stem">
        {number !== undefined && number !== '' && <span className="exam-number">{number}.</span>}
        <span className="exam-stem-body">
          <MathText text={stem} />
          {points ? <span className="exam-points"> [{points}점]</span> : null}
        </span>
      </div>
      {box && box.items.length > 0 && <ExamBoxView box={box} />}
      {figure ? (
        <div className="exam-figure">
          <FigureView figure={figure} presentation={figurePresentation} fallbackUrl="" caption="" alt={label ? `${label} 그림` : '문제 그림'} />
        </div>
      ) : words ? (
        <pre className="exam-figure-text">{words}</pre>
      ) : null}
      {choiceMode === 'print' && choices && choices.length > 0 && <ExamChoicesPrint choices={choices} />}
      {children}
    </section>
  );
}
