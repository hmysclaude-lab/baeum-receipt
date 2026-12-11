import type { RecoveredRevision } from '../../lib/aiJobApply.ts';
import { useEffect, useRef, useState } from 'react';
import { BookOpen, ChevronDown, ChevronRight, ChevronUp, ExternalLink, RotateCcw } from 'lucide-react';
import { Button } from '@astryxdesign/core/Button';
import type {
  CurriculumCoreData,
  CurriculumUnit,
  HStepsStage,
  ReconstructedItem,
  StudentCase,
} from '../../types/domain.ts';
import { getCurriculumIndex, getPrereqLevels, getSuccLevels } from '../../lib/curriculum.ts';
import {
  DEFAULT_TEACHING_LINK_URL,
  sanitizeTeachingLinkLabel,
  sanitizeTeachingLinkUrl,
} from '../../lib/modelCatalog.ts';
import { HStepsIcon } from '../HStepsIcon.tsx';
import { ScanPanel } from './ScanPanel.tsx';
import { ExpressPanel } from './ExpressPanel.tsx';
import { FeedbackPanel } from './FeedbackPanel.tsx';
import { ReflectPanel } from './ReflectPanel.tsx';
import type { CroppedImageResult } from '../ImageCropModal.tsx';

export function WorkspaceFlow({
  core,
  studentCase,
  recoveredRevision,
  scanPhoto,
  expressPhoto,
  expressPhotoExpiresAt,
  teachingLinkUrl,
  teachingLinkLabel,
  onPickPhoto,
  onRecropPhoto,
  onRemovePhoto,
  onUpdateCase,
  onSelectUnit,
  onOpenUnitPicker,
  onResetNextStudent,
  onIssueStageReceipt,
  onIssueVariantReceipt,
  onPersonalKeyRequired,
  onToast,
}: {
  core: CurriculumCoreData;
  studentCase: StudentCase;
  recoveredRevision?: RecoveredRevision | null;
  scanPhoto: CroppedImageResult | null;
  expressPhoto: CroppedImageResult | null;
  expressPhotoExpiresAt?: string | null;
  teachingLinkUrl?: string;
  teachingLinkLabel?: string;
  onPickPhoto: (slot: 'scan' | 'express', file: File) => void;
  onRecropPhoto: (slot: 'scan' | 'express') => void;
  onRemovePhoto: (slot: 'scan' | 'express') => void;
  onUpdateCase: (updater: (prev: StudentCase) => StudentCase, forCaseId?: string) => void;
  onSelectUnit: (u: CurriculumUnit) => void;
  onOpenUnitPicker: () => void;
  onResetNextStudent: () => void;
  onIssueStageReceipt: (stage: 'scan' | 'express' | 'feedback') => void;
  onIssueVariantReceipt: (item: ReconstructedItem) => boolean;
  onPersonalKeyRequired: (tiers: string[], msg: string) => void;
  onToast: (msg: string) => void;
}) {
  const [chainOpen, setChainOpen] = useState(false);
  const stepperRef = useRef<HTMLElement | null>(null);

  const { unitMap, stdMap, succMap } = getCurriculumIndex(core);
  const curUnit = studentCase.unitId ? unitMap.get(studentCase.unitId) : null;
  const safeTeachingUrl = sanitizeTeachingLinkUrl(teachingLinkUrl) ?? DEFAULT_TEACHING_LINK_URL;
  const safeTeachingLabel = sanitizeTeachingLinkLabel(teachingLinkLabel);

  // Auto-scroll active stage tab smoothly into the horizontal phone tab strip
  useEffect(() => {
    const nav = stepperRef.current;
    if (!nav) return;
    const activeBtn = nav.querySelector<HTMLElement>('[aria-current="step"]');
    if (!activeBtn) return;
    if (nav.scrollWidth <= nav.clientWidth + 1) return;
    const targetLeft = Math.max(
      0,
      Math.min(
        nav.scrollWidth - nav.clientWidth,
        activeBtn.offsetLeft - (nav.clientWidth - activeBtn.offsetWidth) / 2,
      ),
    );
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    nav.scrollTo({ left: targetLeft, behavior: reduced ? 'auto' : 'smooth' });
  }, [studentCase.currentStage]);

  const setStage = (stage: HStepsStage) => {
    onUpdateCase((prev) => ({ ...prev, currentStage: stage }));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const preIds = curUnit ? getPrereqLevels(unitMap, curUnit.id, 1)[0] || [] : [];
  const postIds = curUnit ? getSuccLevels(succMap, unitMap, curUnit.id, 1)[0] || [] : [];

  return (
    <div className="hsteps-workspace">
      {/* 현재 단원 & 계열 바 */}
      <div className="unit-bar">
        <span className="hint unit-bar-label">지금 단원</span>
        <div className="unit-bar-cur">
          {curUnit ? (
            <>
              <span className="meta-tag">{curUnit.gradeLabel}</span>
              <span>{curUnit.name}</span>
              <span className="hint unit-bar-school-level">
                ({curUnit.schoolLevel === 'elementary' ? '초등' : curUnit.schoolLevel === 'middle' ? '중학' : '고등'})
              </span>
            </>
          ) : (
            <span className="hint">단원을 선택해 주세요 (초·중·고 {core.counts.standards} 성취기준 지원)</span>
          )}
        </div>
        <div className="row unit-bar-actions">
          <Button
            label="단원 고르기"
            variant="primary"
            size="lg"
            icon={<BookOpen size={15} />}
            onClick={onOpenUnitPicker}
          />
          {curUnit && (
            <Button
              label="계열 보기"
              variant="ghost"
              size="lg"
              icon={chainOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
              onClick={() => setChainOpen((v) => !v)}
            />
          )}
          <Button
            label="다음 학생"
            variant="secondary"
            size="lg"
            icon={<RotateCcw size={15} />}
            onClick={onResetNextStudent}
          />
        </div>

        {chainOpen && curUnit && (
          <div className="unit-bar-chain">
            <div className="row unit-bar-chain-tags">
              {preIds.map((pid) => {
                const pu = unitMap.get(pid);
                return pu ? (
                  <span key={pid} className="meta-tag muted">{pu.shortGrade} {pu.name}</span>
                ) : null;
              })}
              {preIds.length > 0 && <ChevronRight size={14} color="var(--muted)" aria-hidden="true" />}
              <span className="meta-tag unit-bar-chain-current">{curUnit.name}</span>
              {postIds.length > 0 && <ChevronRight size={14} color="var(--muted)" aria-hidden="true" />}
              {postIds.map((sid) => {
                const su = unitMap.get(sid);
                return su ? (
                  <span key={sid} className="meta-tag warn">{su.shortGrade} {su.name}</span>
                ) : null;
              })}
            </div>
            <div className="hint">
              {curUnit.standardIds.map((sid) => (
                <div key={sid}>[{sid}] {stdMap.get(sid)?.text || ''}</div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* H-STEPS 의미 요약 바 */}
      <div className="hsteps-meaning-bar" aria-label="H-STEPS 5단계 학습 흐름 의미">
        <span className="meta-tag hsteps-human-pill">
          <HStepsIcon stage="human" size={20} />
          <span>H (Human · 교사 주도)</span>
        </span>
        <span className="hsteps-meaning-flow">
          <span>S(진단)</span>
          <ChevronRight size={13} aria-hidden="true" />
          <span>T(수업 · {safeTeachingLabel})</span>
          <ChevronRight size={13} aria-hidden="true" />
          <span>E(사고표현)</span>
          <ChevronRight size={13} aria-hidden="true" />
          <span>P(맞춤피드백)</span>
          <ChevronRight size={13} aria-hidden="true" />
          <span>S(성찰·재구성)</span>
        </span>
      </div>

      {/* H-STEPS 5단계 스텝퍼 */}
      <nav ref={stepperRef} className="stage-stepper" aria-label="H-STEPS 5단계 학습 흐름">
        <button
          type="button"
          aria-current={studentCase.currentStage === 'scan' ? 'step' : undefined}
          data-stage="scan"
          className={`stage-btn ${studentCase.currentStage === 'scan' ? 'active' : ''}`}
          onClick={() => setStage('scan')}
        >
          <HStepsIcon stage="scan" size={34} className="stage-step-icon" />
          <span className="stage-btn-text">
            <span className="st-ko">S · 출발점 진단</span>
            <span className="st-en">Scan</span>
          </span>
        </button>

        <a
          href={safeTeachingUrl}
          target="_blank"
          rel="noopener noreferrer"
          data-stage="teaching"
          className="stage-btn stage-t-link"
          title={`T · 수업 실행 단계: ${safeTeachingLabel} (${safeTeachingUrl}) 새 탭으로 열기 · 설정에서 변경 가능`}
          aria-label={`T 수업 실행: ${safeTeachingLabel} 새 탭으로 열기 (설정에서 연동 주소 변경 가능)`}
        >
          <HStepsIcon stage="teaching" size={34} className="stage-step-icon" />
          <span className="stage-btn-text">
            <span className="st-ko">T · 수업 실행</span>
            <span className="st-en st-en-link">
              <span className="st-en-truncate">{safeTeachingLabel}</span>
              <ExternalLink size={11} aria-hidden="true" style={{ flexShrink: 0 }} />
            </span>
          </span>
        </a>

        <button
          type="button"
          aria-current={studentCase.currentStage === 'express' ? 'step' : undefined}
          data-stage="express"
          className={`stage-btn ${studentCase.currentStage === 'express' ? 'active' : ''}`}
          onClick={() => setStage('express')}
        >
          <HStepsIcon stage="express" size={34} className="stage-step-icon" />
          <span className="stage-btn-text">
            <span className="st-ko">E · 사고 드러내기</span>
            <span className="st-en">Express</span>
          </span>
        </button>

        <button
          type="button"
          aria-current={studentCase.currentStage === 'feedback' ? 'step' : undefined}
          data-stage="feedback"
          className={`stage-btn ${studentCase.currentStage === 'feedback' ? 'active' : ''}`}
          onClick={() => setStage('feedback')}
        >
          <HStepsIcon stage="feedback" size={34} className="stage-step-icon" />
          <span className="stage-btn-text">
            <span className="st-ko">P · 맞춤 피드백</span>
            <span className="st-en">Personalized</span>
          </span>
        </button>

        <button
          type="button"
          aria-current={studentCase.currentStage === 'reflect' ? 'step' : undefined}
          data-stage="reflect"
          className={`stage-btn ${studentCase.currentStage === 'reflect' ? 'active' : ''}`}
          onClick={() => setStage('reflect')}
        >
          <HStepsIcon stage="reflect" size={34} className="stage-step-icon" />
          <span className="stage-btn-text">
            <span className="st-ko">S · 성찰 · 재구성</span>
            <span className="st-en">Self-reflection</span>
          </span>
        </button>
      </nav>

      {studentCase.currentStage === 'scan' && (
        <ScanPanel
          core={core}
          studentCase={studentCase}
          photo={scanPhoto}
          teachingLinkUrl={safeTeachingUrl}
          teachingLinkLabel={safeTeachingLabel}
          onPickImageFile={(f) => onPickPhoto('scan', f)}
          onRecropImage={() => onRecropPhoto('scan')}
          onRemoveImage={() => onRemovePhoto('scan')}
          onUpdateCase={onUpdateCase}
          onOpenUnitPicker={onOpenUnitPicker}
          onIssueReceipt={() => onIssueStageReceipt('scan')}
          onPersonalKeyRequired={onPersonalKeyRequired}
          onGoStage={setStage}
          onToast={onToast}
        />
      )}

      {studentCase.currentStage === 'express' && (
        <ExpressPanel
          core={core}
          studentCase={studentCase}
          photo={expressPhoto}
          problemPhoto={scanPhoto}
          photoExpiresAt={expressPhotoExpiresAt}
          onPickImageFile={(f) => onPickPhoto('express', f)}
          onRecropImage={() => onRecropPhoto('express')}
          onRemoveImage={() => onRemovePhoto('express')}
          onUpdateCase={onUpdateCase}
          onOpenUnitPicker={onOpenUnitPicker}
          onIssueReceipt={() => onIssueStageReceipt('express')}
          onPersonalKeyRequired={onPersonalKeyRequired}
          onGoStage={setStage}
          onToast={onToast}
        />
      )}

      {studentCase.currentStage === 'feedback' && (
        <FeedbackPanel
          core={core}
          studentCase={studentCase}
          onUpdateCase={onUpdateCase}
          onOpenUnitPicker={onOpenUnitPicker}
          onIssueReceipt={() => onIssueStageReceipt('feedback')}
          onPersonalKeyRequired={onPersonalKeyRequired}
          onGoStage={setStage}
          onToast={onToast}
        />
      )}

      {studentCase.currentStage === 'reflect' && (
        <ReflectPanel
          core={core}
          studentCase={studentCase}
          // The problem photo first (S), then the solution photo (E), which usually shows the problem too.
          fallbackPhoto={scanPhoto || expressPhoto}
          fallbackPhotoSlot={scanPhoto ? 'scan' : 'express'}
          fallbackPhotoId={scanPhoto ? studentCase.scan.photoId : studentCase.express.photoId}
          recoveredRevision={recoveredRevision}
          onSelectUnit={onSelectUnit}
          onUpdateCase={onUpdateCase}
          onOpenUnitPicker={onOpenUnitPicker}
          onIssueReceipt={onIssueVariantReceipt}
          onPersonalKeyRequired={onPersonalKeyRequired}
          onToast={onToast}
        />
      )}
    </div>
  );
}
