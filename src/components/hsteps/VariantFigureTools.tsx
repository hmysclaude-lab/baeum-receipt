import { useState } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { PenLine, RefreshCw, Shapes } from 'lucide-react';
import type { ReconstructedItem, StudentCase } from '../../types/domain.ts';
import type { FigureSpec } from '../../lib/figure/spec.ts';
import { callRedrawFigureAi, PersonalKeyRequiredClientError } from '../../lib/api.ts';
import { checkedFigure, resolveCoreProblem } from '../../lib/coreProblem.ts';
import { figureRevealsAnswer } from '../../lib/figure/variantFigureGuard.ts';
import { ExamItem } from '../exam/ExamItem.tsx';
import { FigureEditDialog } from '../figure/FigureEditDialog.tsx';

/**
 * What a teacher can do about a variant's figure:
 * - 「그림 편집」: labels, marks and 「수치 바꾸기」 on the figure it has (ATIMATH's figure editor).
 * - 「그림 다시 그리기」: AI draws it again, told what the checker found.
 * - 「원본 그림으로 그리기」: start from the original problem's figure and change its numbers to this variant's.
 * A figure that was expected but did not pass the check (`figureRepair`) is said plainly, never hidden.
 */
export function VariantFigureTools({
  item,
  originalFigure,
  unitLabel,
  caseId,
  onChange,
  onToast,
}: {
  item: ReconstructedItem;
  originalFigure: FigureSpec | null;
  unitLabel: string;
  caseId: string;
  onChange: (patch: Partial<ReconstructedItem>) => void;
  onToast: (msg: string) => void;
}) {
  const [editing, setEditing] = useState<null | 'own' | 'original'>(null);
  const [redrawing, setRedrawing] = useState(false);
  const missing = !item.figure && Boolean(item.figureRepair);

  const keep = (figure: unknown, presentation?: unknown) => {
    const kept = checkedFigure(figure);
    if (!kept) {
      onToast('그림 검사를 통과하지 못해 적용하지 않았습니다.');
      return false;
    }
    const leak = figureRevealsAnswer(kept, {
      prompt: item.prompt,
      choices: item.choices ?? [],
      answer: { choiceId: item.answer.choiceId || '', canonical: item.answer.canonical, acceptable: item.answer.acceptable ?? [] },
    });
    onChange({
      figure: kept,
      figurePresentation: presentation,
      figureRepair: null,
      figureGuardWarning: leak ? `그림에 정답이 드러날 수 있어요: ${leak}` : null,
    });
    return true;
  };

  const redraw = async () => {
    if (redrawing) return;
    setRedrawing(true);
    try {
      const { figure, note } = await callRedrawFigureAi({ caseId, unitLabel, item, originalFigure });
      if (figure) {
        keep(figure);
        onToast('그림을 다시 그렸습니다.');
      } else {
        onChange({ figureRepair: { errors: [note, ...(item.figureRepair?.errors ?? [])].slice(0, 8), failed: item.figureRepair?.failed } });
        onToast(note);
      }
    } catch (err) {
      onToast(err instanceof PersonalKeyRequiredClientError ? err.message : err instanceof Error ? err.message : '그림을 다시 그리지 못했습니다.');
    } finally {
      setRedrawing(false);
    }
  };

  return (
    <div className="variant-figure-tools" data-figure-state={item.figure ? 'drawn' : missing ? 'missing' : 'none'}>
      {missing && (
        <Banner
          status="warning"
          title="그림이 검사를 통과하지 못했어요"
          description={`${item.figureRepair?.errors[0] || '문항의 수치와 그림이 맞지 않았습니다.'} 다시 그리거나${originalFigure ? ' 원본 그림에서 수치를 바꿔' : ''} 직접 맞춰 주세요.`}
        />
      )}
      {item.figure && item.figureGuardWarning && <Banner status="warning" title="그림 확인" description={item.figureGuardWarning} />}
      {!item.figure && !missing && item.figureGuardWarning && <Banner status="warning" title="도형 정답 노출 차단" description={item.figureGuardWarning} />}
      <div className="row variant-figure-actions">
        {item.figure && <Button label="그림 편집" variant="secondary" size="lg" icon={<PenLine size={15} />} onClick={() => setEditing('own')} />}
        {(missing || item.figure) && (
          <Button
            label={redrawing ? '그림 다시 그리는 중…' : '그림 다시 그리기'}
            variant={missing ? 'primary' : 'ghost'}
            size="lg"
            icon={<RefreshCw size={15} />}
            isDisabled={redrawing}
            onClick={() => void redraw()}
          />
        )}
        {!item.figure && originalFigure && (
          <Button label="원본 그림으로 그리기" variant="secondary" size="lg" icon={<Shapes size={15} />} onClick={() => setEditing('original')} />
        )}
      </div>
      {editing && (editing === 'own' ? item.figure : originalFigure) && (
        <FigureEditDialog
          figure={editing === 'own' ? item.figure : originalFigure}
          presentation={editing === 'own' ? item.figurePresentation : undefined}
          name={editing === 'own' ? '재구성 문항 그림' : '원본 그림에서 시작 — 「수치 바꾸기」로 이 문항의 숫자에 맞추세요'}
          onClose={() => setEditing(null)}
          onApply={({ figure, presentation }) => {
            if (keep(figure, presentation)) {
              setEditing(null);
              onToast('문항 그림을 적용했습니다.');
            }
          }}
        />
      )}
    </div>
  );
}

/** Under the original-problem field in R: the original as an exam item, and its figure (edit / remove). */
export function OriginalProblemPreview({
  studentCase,
  onUpdateCase,
  onToast,
}: {
  studentCase: StudentCase;
  onUpdateCase: (updater: (prev: StudentCase) => StudentCase, forCaseId?: string) => void;
  onToast: (msg: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const core = resolveCoreProblem(studentCase, 'reflect');
  if (!core.text && !core.figure && !core.figureText) return null;
  const from = core.source === 'reflect' ? '' : core.source === 'express' ? 'E 단계의 문제' : 'S 단계의 핵심 문제';
  // Editing the figure makes it R's own copy (with the words it belongs to).
  const setFigure = (figure: FigureSpec | null, presentation?: unknown) =>
    onUpdateCase((prev) => {
      const reflect = { ...prev.reflect, originalProblem: prev.reflect.originalProblem.trim() ? prev.reflect.originalProblem : core.text, originalFigure: figure };
      if (figure && presentation !== undefined) reflect.originalFigurePresentation = presentation;
      else delete reflect.originalFigurePresentation;
      return { ...prev, reflect };
    }, studentCase.id);
  return (
    <div className="stage-problem-card" data-stage-problem="reflect">
      <div className="stage-problem-head">
        <span className="stage-problem-title">원본 문항{from ? ` · ${from}` : ''}</span>
        {core.origin === 'ai' && !core.confirmed && <span className="stage-problem-badge is-ai">AI가 사진에서 읽음 · 확인 전</span>}
        <div className="stage-problem-actions">
          {core.figure && (
            <>
              <Button label="그림 편집" variant="secondary" size="lg" icon={<PenLine size={15} />} onClick={() => setEditing(true)} />
              <Button
                label="그림 빼기"
                variant="ghost"
                size="lg"
                onClick={() => {
                  setFigure(null);
                  onToast('원본 그림을 뺐습니다. 재구성 문항은 그림 없이 만들어집니다.');
                }}
              />
            </>
          )}
        </div>
      </div>
      <ExamItem stem={core.text || '(문제 글 없음)'} figure={core.figure} figurePresentation={core.figurePresentation} figureText={core.figureText} label="원본 문항" />
      {editing && core.figure && (
        <FigureEditDialog
          figure={core.figure}
          presentation={core.figurePresentation}
          name="원본 문항 그림"
          onClose={() => setEditing(false)}
          onApply={({ figure, presentation }) => {
            const kept = checkedFigure(figure);
            if (!kept) {
              onToast('그림 검사를 통과하지 못해 적용하지 않았습니다.');
              return;
            }
            setFigure(kept, presentation);
            setEditing(false);
            onToast('원본 그림을 고쳤습니다.');
          }}
        />
      )}
    </div>
  );
}
