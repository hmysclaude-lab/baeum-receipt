import { useState } from 'react';
import { BookOpen, ChevronDown, ChevronRight, ChevronUp, ExternalLink, RotateCcw } from 'lucide-react';
import { Button } from '@astryxdesign/core/Button';
import type {
  CurriculumCoreData,
  CurriculumUnit,
  HStepsStage,
  ReconstructedItem,
  StudentCase,
} from '../../types/domain.ts';
import { buildSuccessorMap, getPrereqLevels, getSuccLevels } from '../../lib/curriculum.ts';
import {
  DEFAULT_TEACHING_LINK_URL,
  sanitizeTeachingLinkLabel,
  sanitizeTeachingLinkUrl,
} from '../../lib/modelCatalog.ts';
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
  scanPhoto: CroppedImageResult | null;
  expressPhoto: CroppedImageResult | null;
  expressPhotoExpiresAt?: string | null;
  teachingLinkUrl?: string;
  teachingLinkLabel?: string;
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
  const safeTeachingUrl = sanitizeTeachingLinkUrl(teachingLinkUrl) ?? DEFAULT_TEACHING_LINK_URL;
  const safeTeachingLabel = sanitizeTeachingLinkLabel(teachingLinkLabel);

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
        <span className="hint" style={{ fontWeight: 700 }}>지금 단원</span>
        <div className="unit-bar-cur">
          {curUnit ? (
            <>
              <span className="meta-tag">{curUnit.gradeLabel}</span>
              <span>{curUnit.name}</span>
              <span className="hint" style={{ fontSize: 12.5 }}>
                ({curUnit.schoolLevel === 'elementary' ? '초등' : curUnit.schoolLevel === 'middle' ? '중학' : '고등'})
              </span>
            </>
          ) : (
            <span className="hint">단원을 선택해 주세요 (초·중·고 435 성취기준 지원)</span>
          )}
        </div>
        <div className="row" style={{ gap: 8 }}>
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
          <div style={{ flexBasis: '100%', paddingTop: 12, borderTop: '1px solid var(--hairline)', fontSize: 13 }}>
            <div className="row" style={{ gap: 6, marginBottom: 8 }}>
              {preIds.map((pid) => {
                const pu = unitMap.get(pid);
                return pu ? (
                  <span key={pid} className="meta-tag muted">{pu.shortGrade} {pu.name}</span>
                ) : null;
              })}
              {preIds.length > 0 && <ChevronRight size={14} color="var(--muted)" aria-hidden="true" />}
              <span className="meta-tag" style={{ background: 'var(--ink)', color: '#ffffff' }}>{curUnit.name}</span>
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
      <div
        className="hsteps-meaning-bar"
        aria-label="H-STEPS 5단계 학습 흐름 의미"
        style={{
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 8,
          marginBottom: 10,
          fontSize: 12.5,
          color: 'var(--muted)',
        }}
      >
        <span className="meta-tag">H (Human · 교사 주도)</span>
        <span
          className="hsteps-meaning-flow"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 4,
          }}
        >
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
      <nav className="stage-stepper" aria-label="H-STEPS 5단계 학습 흐름">
        <button
          type="button"
          aria-current={studentCase.currentStage === 'scan' ? 'step' : undefined}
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

        <a
          href={safeTeachingUrl}
          target="_blank"
          rel="noopener noreferrer"
          data-stage="teaching"
          className="stage-btn stage-t-link"
          title={`T · 수업 실행 단계: ${safeTeachingLabel} (${safeTeachingUrl}) 새 탭으로 열기 · 설정에서 변경 가능`}
          aria-label={`T 수업 실행: ${safeTeachingLabel} 새 탭으로 열기 (설정에서 연동 주소 변경 가능)`}
          style={{ textDecoration: 'none' }}
        >
          <span
            className="stage-letter stage-letter-t"
            aria-hidden="true"
            style={{ background: 'var(--soft)', color: 'var(--accent)' }}
          >
            T
          </span>
          <span style={{ minWidth: 0 }}>
            <span className="st-ko">수업 실행</span>
            <span
              className="st-en"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 3,
                maxWidth: '100%',
              }}
            >
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {safeTeachingLabel}
              </span>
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
          <span className="stage-letter">E</span>
          <span>
            <span className="st-ko">사고 드러내기</span>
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
          <span className="stage-letter">P</span>
          <span>
            <span className="st-ko">맞춤 피드백</span>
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
          <span className="stage-letter">S</span>
          <span>
            <span className="st-ko">성찰 · 재구성</span>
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
