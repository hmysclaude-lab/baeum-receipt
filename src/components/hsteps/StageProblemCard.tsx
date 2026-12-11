import { useState, type ReactNode } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { InternationalizationProvider } from '@astryxdesign/core/i18n';
import { Lightbox } from '@astryxdesign/core/Lightbox';
import { CheckCircle2, Maximize2, PenLine, Trash2 } from 'lucide-react';
import type { StudentCase } from '../../types/domain.ts';
import type { CroppedImageResult } from '../ImageCropModal.tsx';
import {
  checkedFigure,
  resolveCoreProblem,
  withProblemConfirmed,
  withProblemFigure,
  type ProblemSlot,
} from '../../lib/coreProblem.ts';
import { ExamItem } from '../exam/ExamItem.tsx';
import { FigureEditDialog } from '../figure/FigureEditDialog.tsx';

/** The viewer's own words in Korean (the app has no Astryx locale provider; only these keys are used here). */
const PHOTO_VIEWER_WORDS = {
  'ko-KR': {
    '@astryx.lightbox.close': '닫기',
    '@astryx.lightbox.mediaViewer': '사진 크게 보기',
    '@astryx.lightbox.zoom': '확대하거나 원래 크기로',
    '@astryx.lightbox.zoomedIn': '확대했습니다. 화살표 키로 움직일 수 있어요.',
    '@astryx.lightbox.zoomedOut': '원래 크기로 돌아왔습니다.',
  },
};

/**
 * The photo the teacher uploaded, as it is: whole (never cropped by the layout, never redrawn), and large when
 * pressed (Escape or 「닫기」 closes it and focus returns to the photo). Teacher screens only: the photo lives in
 * the browser's memory (`useCaseStore`: `scanPhoto`, `expressPhoto`) and is never written into the case, so it
 * cannot reach a receipt.
 */
export function ProblemPhoto({
  photo,
  alt,
  title = '처음 올린 사진',
  note,
  actions,
}: {
  photo: CroppedImageResult;
  /** What the photo is, e.g. 「핵심 문제 사진」. Names the image, the button and the large view. */
  alt: string;
  title?: string;
  /** A short remark beside the title, e.g. where the photo came from. */
  note?: string;
  /** Buttons that act on the photo itself (다시 자르기, 삭제). */
  actions?: ReactNode;
}) {
  // The viewer is mounted on the first press, so a closed card does not hold a second copy of the picture.
  const [viewer, setViewer] = useState<'never' | 'open' | 'closed'>('never');
  return (
    <figure className="problem-photo" data-problem-photo>
      <figcaption className="problem-photo-head">
        <span className="stage-problem-title">{title}</span>
        {note && <span className="hint">{note}</span>}
      </figcaption>
      <button
        type="button"
        className="problem-photo-open"
        aria-label={`${alt} 크게 보기`}
        aria-haspopup="dialog"
        onClick={() => setViewer('open')}
      >
        <img src={photo.url} alt="" />
        <span className="problem-photo-zoom" aria-hidden="true">
          <Maximize2 size={14} />
          크게 보기
        </span>
      </button>
      {actions && <div className="problem-photo-acts">{actions}</div>}
      {viewer !== 'never' && (
        <InternationalizationProvider locale="ko-KR" overrides={PHOTO_VIEWER_WORDS}>
          <Lightbox
            isOpen={viewer === 'open'}
            onOpenChange={(open) => setViewer(open ? 'open' : 'closed')}
            media={{ src: photo.url, alt }}
            hasZoom
          />
        </InternationalizationProvider>
      )}
    </figure>
  );
}

/**
 * Under a stage's problem field (S, E): the photo as it was uploaded first (when the browser still has it), then
 * the problem as an exam item, with what AI read from the photo marked until the teacher confirms or edits it,
 * and the figure (edit / remove). Text edits go through the field above (`withTeacherProblemText`).
 * With a photo and nothing read yet, the card is the photo alone.
 */
export function StageProblemCard({
  slot,
  studentCase,
  onUpdateCase,
  onToast,
  photo,
  photoAlt,
  photoNote,
  photoActions,
}: {
  slot: ProblemSlot;
  studentCase: StudentCase;
  onUpdateCase: (updater: (prev: StudentCase) => StudentCase, forCaseId?: string) => void;
  onToast: (msg: string) => void;
  /** The uploaded photo this problem was read from (the store's `scanPhoto` / `expressPhoto`), if it is still kept. */
  photo?: CroppedImageResult | null;
  photoAlt?: string;
  photoNote?: string;
  photoActions?: ReactNode;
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
  const hasProblem = Boolean(own.text || figure || own.figureText);
  if (!hasProblem && !photo) return null;
  const shownPhoto = photo ? (
    <ProblemPhoto photo={photo} alt={photoAlt || (slot === 'scan' ? '핵심 문제 사진' : '문제 사진')} note={photoNote} actions={photoActions} />
  ) : null;
  if (!hasProblem) {
    return (
      <div className="stage-problem-card" data-stage-problem={slot} data-has-photo="true">
        {shownPhoto}
      </div>
    );
  }
  // Beside the photo, what AI read is named as such; the badge then only says whether the teacher has checked it.
  const readFromPhoto = Boolean(photo) && stage.problemOrigin === 'ai';

  return (
    <div className="stage-problem-card" data-stage-problem={slot} data-has-photo={photo ? 'true' : undefined}>
      {shownPhoto}
      <div className="stage-problem-head">
        <span className="stage-problem-title">{readFromPhoto ? 'AI가 읽은 내용' : '문항으로 보기'}</span>
        {unconfirmed ? (
          <span className="stage-problem-badge is-ai" role="status">
            {readFromPhoto ? '확인 전' : 'AI가 사진에서 읽음 · 확인 전'}
          </span>
        ) : stage.problemOrigin === 'ai' ? (
          <span className="stage-problem-badge">{readFromPhoto ? '확인함' : 'AI가 읽음 · 확인함'}</span>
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
