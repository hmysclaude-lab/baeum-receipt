import { useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { CheckCircle2, PenLine, Trash2 } from 'lucide-react';
import type { StudentCase } from '../../types/domain.ts';
import {
  checkedFigure,
  resolveCoreProblem,
  withProblemConfirmed,
  withProblemFigure,
  type ProblemSlot,
} from '../../lib/coreProblem.ts';
import { ExamItem } from '../exam/ExamItem.tsx';
import { FigureEditDialog } from '../figure/FigureEditDialog.tsx';

/**
 * Under a stage's problem field (S, E): the problem as an exam item, with what AI read from the photo marked
 * until the teacher confirms or edits it, and the figure (edit / remove). Text edits go through the field above
 * (`withTeacherProblemText`).
 */
export function StageProblemCard({
  slot,
  studentCase,
  onUpdateCase,
  onToast,
}: {
  slot: ProblemSlot;
  studentCase: StudentCase;
  onUpdateCase: (updater: (prev: StudentCase) => StudentCase, forCaseId?: string) => void;
  onToast: (msg: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const stage = studentCase[slot];
  // Only this stage's own problem (E falls back to S's elsewhere; here we show what this stage holds).
  const own = resolveCoreProblem(
    slot === 'scan'
      ? studentCase
      : { ...studentCase, scan: { ...studentCase.scan, problem: '', problemFigure: null, problemFigureText: '' } },
    slot,
  );
  const figure = checkedFigure(stage.problemFigure);
  const unconfirmed = stage.problemOrigin === 'ai' && !stage.problemConfirmed && Boolean((stage.problem || '').trim());
  if (!own.text && !figure && !own.figureText) return null;

  return (
    <div className="stage-problem-card" data-stage-problem={slot}>
      <div className="stage-problem-head">
        <span className="stage-problem-title">문항으로 보기</span>
        {unconfirmed ? (
          <span className="stage-problem-badge is-ai" role="status">
            AI가 사진에서 읽음 · 확인 전
          </span>
        ) : stage.problemOrigin === 'ai' ? (
          <span className="stage-problem-badge">AI가 읽음 · 확인함</span>
        ) : null}
        <div className="stage-problem-actions">
          {unconfirmed && (
            <Button
              label="확인"
              variant="secondary"
              size="lg"
              icon={<CheckCircle2 size={15} />}
              onClick={() => {
                onUpdateCase((prev) => withProblemConfirmed(prev, slot), studentCase.id);
                onToast('AI가 읽은 문제를 확인했습니다. 고칠 곳이 있으면 위 칸에서 고치세요.');
              }}
            />
          )}
          {figure && (
            <>
              <Button label="그림 편집" variant="secondary" size="lg" icon={<PenLine size={15} />} onClick={() => setEditing(true)} />
              <Button
                label="그림 빼기"
                variant="ghost"
                size="lg"
                icon={<Trash2 size={15} />}
                onClick={() => {
                  onUpdateCase((prev) => withProblemFigure(prev, slot, null), studentCase.id);
                  onToast('문제 그림을 뺐습니다.');
                }}
              />
            </>
          )}
        </div>
      </div>
      <ExamItem
        stem={own.text || '(문제 글 없음)'}
        figure={figure}
        figurePresentation={figure ? stage.problemFigurePresentation : undefined}
        figureText={own.figureText}
        label={slot === 'scan' ? '핵심 문제' : 'E 단계 문제'}
      />
      {editing && figure && (
        <FigureEditDialog
          figure={figure}
          presentation={stage.problemFigurePresentation}
          name="문제 그림"
          onClose={() => setEditing(false)}
          onApply={({ figure: next, presentation }) => {
            const kept = checkedFigure(next);
            if (!kept) {
              onToast('그림 검사를 통과하지 못해 적용하지 않았습니다.');
              return;
            }
            onUpdateCase((prev) => withProblemFigure(prev, slot, kept, presentation), studentCase.id);
            setEditing(false);
            onToast('문제 그림을 고쳤습니다.');
          }}
        />
      )}
    </div>
  );
}
