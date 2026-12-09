import { useState } from 'react';
import { BookOpen, ChevronDown, ChevronUp, RotateCcw } from 'lucide-react';
import type {
  CurriculumCoreData,
  CurriculumUnit,
  HStepsStage,
  ReconstructedItem,
  StudentCase,
} from '../../types/domain.ts';
import { buildSuccessorMap, getPrereqLevels, getSuccLevels } from '../../lib/curriculum.ts';
import { ScanPanel } from './ScanPanel.tsx';
import { ExpressPanel } from './ExpressPanel.tsx';
import { FeedbackPanel } from './FeedbackPanel.tsx';
import { ReflectPanel } from './ReflectPanel.tsx';
import type { CroppedImageResult } from '../ImageCropModal.tsx';

export function WorkspaceFlow({
  core,
  studentCase,
  scanPhoto,
  expressPhoto,
  expressPhotoExpiresAt,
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
  scanPhoto: CroppedImageResult | null;
  expressPhoto: CroppedImageResult | null;
  expressPhotoExpiresAt?: string | null;
  onPickPhoto: (slot: 'scan' | 'express', file: File) => void;
  onRecropPhoto: (slot: 'scan' | 'express') => void;
  onRemovePhoto: (slot: 'scan' | 'express') => void;
  onUpdateCase: (updater: (prev: StudentCase) => StudentCase) => void;
  onSelectUnit: (u: CurriculumUnit) => void;
  onOpenUnitPicker: () => void;
  onResetNextStudent: () => void;
  onIssueStageReceipt: (stage: 'scan' | 'express' | 'feedback') => void;
  onIssueVariantReceipt: (item: ReconstructedItem) => void;
  onPersonalKeyRequired: (tiers: string[], msg: string) => void;
  onToast: (msg: string) => void;
}) {
  const [chainOpen, setChainOpen] = useState(false);

  const unitMap = new Map(core.units.map((u) => [u.id, u]));
  const stdMap = new Map(core.standards.map((s) => [s.id, s]));
  const succMap = buildSuccessorMap(core.units);
  const curUnit = studentCase.unitId ? unitMap.get(studentCase.unitId) : null;

  const setStage = (stage: HStepsStage) => {
    onUpdateCase((prev) => ({ ...prev, currentStage: stage }));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const preIds = curUnit ? getPrereqLevels(unitMap, curUnit.id, 1)[0] || [] : [];
  const postIds = curUnit ? getSuccLevels(succMap, unitMap, curUnit.id, 1)[0] || [] : [];

  return (
    <div>
      {/* 현재 단원 & 계열 바 */}
      <div className="unit-bar">
        <span className="hint" style={{ fontWeight: 750 }}>지금 단원</span>
        <div className="unit-bar-cur" style={{ flex: 1 }}>
          {curUnit ? (
            <>
              <span className="pill">{curUnit.gradeLabel}</span>
              <span>{curUnit.name}</span>
              <span className="hint" style={{ fontSize: 12 }}>
                ({curUnit.schoolLevel === 'elementary' ? '초등' : curUnit.schoolLevel === 'middle' ? '중학' : '고등'})
              </span>
            </>
          ) : (
            <span className="hint">단원을 골라 주세요 (초·중·고 435 성취기준 지원)</span>
          )}
        </div>
        <div className="row" style={{ gap: 6 }}>
          <button type="button" className="sm primary" onClick={onOpenUnitPicker}>
            <BookOpen size={14} /> 단원 고르기
          </button>
          {curUnit && (
            <button type="button" className="sm ghost" onClick={() => setChainOpen((v) => !v)}>
              계열 보기 {chainOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </button>
          )}
          <button
            type="button"
            className="sm"
            onClick={onResetNextStudent}
            title="단원은 유지하고 다음 학생 새 사례를 시작합니다"
          >
            <RotateCcw size={14} /> 다음 학생
          </button>
        </div>

        {chainOpen && curUnit && (
          <div style={{ flexBasis: '100%', paddingTop: 10, borderTop: '1px solid var(--hairline)', fontSize: 12.5 }}>
            <div className="row" style={{ gap: 6, marginBottom: 6 }}>
              {preIds.map((pid) => {
                const pu = unitMap.get(pid);
                return pu ? (
                  <span key={pid} className="pill muted">{pu.shortGrade} {pu.name}</span>
                ) : null;
              })}
              {preIds.length > 0 && <span className="hint">→</span>}
              <span className="pill" style={{ background: 'var(--ink)', color: '#ffffff' }}>{curUnit.name}</span>
              {postIds.length > 0 && <span className="hint">→</span>}
              {postIds.map((sid) => {
                const su = unitMap.get(sid);
                return su ? (
                  <span key={sid} className="pill warn">{su.shortGrade} {su.name}</span>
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

      {/* H-STEPS 단계 스텝퍼 (S -> T 수업 -> E -> P -> S) */}
      <div className="stage-stepper" role="tablist" aria-label="H-STEPS 진단 단계">
        <button
          type="button"
          role="tab"
          aria-selected={studentCase.currentStage === 'scan'}
          data-stage="scan"
          className={`stage-btn ${studentCase.currentStage === 'scan' ? 'active' : ''}`}
          onClick={() => setStage('scan')}
        >
          <span className="stage-letter">S</span>
          <span>
            <span className="st-ko">출발점 진단</span>
            <span className="st-en">Scan</span>
          </span>
        </button>

        <div className="stage-t-chip" title="선생님이 학생과 직접 수업하는 단계">
          T · 수업
        </div>

        <button
          type="button"
          role="tab"
          aria-selected={studentCase.currentStage === 'express'}
          data-stage="express"
          className={`stage-btn ${studentCase.currentStage === 'express' ? 'active' : ''}`}
          onClick={() => setStage('express')}
        >
          <span className="stage-letter">E</span>
          <span>
            <span className="st-ko">사고 드러내기</span>
            <span className="st-en">Express</span>
          </span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={studentCase.currentStage === 'feedback'}
          data-stage="feedback"
          className={`stage-btn ${studentCase.currentStage === 'feedback' ? 'active' : ''}`}
          onClick={() => setStage('feedback')}
        >
          <span className="stage-letter">P</span>
          <span>
            <span className="st-ko">맞춤 피드백</span>
            <span className="st-en">Personalized</span>
          </span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={studentCase.currentStage === 'reflect'}
          data-stage="reflect"
          className={`stage-btn ${studentCase.currentStage === 'reflect' ? 'active' : ''}`}
          onClick={() => setStage('reflect')}
        >
          <span className="stage-letter">S</span>
          <span>
            <span className="st-ko">성찰 · 재구성</span>
            <span className="st-en">Self-reflection</span>
          </span>
        </button>
      </div>

      {/* 활성 단계 패널 */}
      {studentCase.currentStage === 'scan' && (
        <ScanPanel
          core={core}
          studentCase={studentCase}
          photo={scanPhoto}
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
          fallbackPhoto={expressPhoto || scanPhoto}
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
