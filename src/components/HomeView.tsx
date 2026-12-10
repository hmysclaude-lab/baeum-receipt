import { useEffect, useRef, useState } from 'react';
import { BookOpen, ChevronRight, ExternalLink, LogIn, PenLine, Sparkles, Upload } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import type { CurriculumCoreData, HStepsStage, StudentCase } from '../types/domain.ts';
import { getCurriculumIndex } from '../lib/curriculum.ts';
import { computeReviewReasons } from '../lib/reviewQueue.ts';
import { CURRENT_VERSION } from '../lib/releaseNotes.ts';
import {
  DEFAULT_TEACHING_LINK_URL,
  sanitizeTeachingLinkLabel,
  sanitizeTeachingLinkUrl,
} from '../lib/modelCatalog.ts';
import { HStepsIcon } from './HStepsIcon.tsx';
import '../styles/updates.css';

export function HomeView({
  core,
  cases,
  userEmail,
  authBusy = false,
  onGoogleLogin,
  teachingLinkUrl,
  teachingLinkLabel,
  onStartFromFile,
  onStartDirect,
  onStartSample,
  onOpenCase,
  onGoCases,
  onOpenUpdates,
}: {
  core: CurriculumCoreData;
  cases: StudentCase[];
  userEmail?: string | null;
  authBusy?: boolean;
  onGoogleLogin?: () => void;
  teachingLinkUrl?: string;
  teachingLinkLabel?: string;
  onStartFromFile: (file: File) => void;
  onStartDirect: () => void;
  onStartSample: () => void;
  onOpenCase: (c: StudentCase, stage?: HStepsStage) => void;
  onGoCases: () => void;
  onOpenUpdates?: () => void;
}) {
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const { unitMap } = getCurriculumIndex(core);
  const safeTeachingUrl = sanitizeTeachingLinkUrl(teachingLinkUrl) ?? DEFAULT_TEACHING_LINK_URL;
  const safeTeachingLabel = sanitizeTeachingLinkLabel(teachingLinkLabel);

  // Document-level paste so Ctrl+V / Cmd+V works even when focus is on sidebar or body
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return;
      }
      const item = Array.from(e.clipboardData?.items || []).find(
        (i) => i.kind === 'file' && i.type.startsWith('image/'),
      );
      if (!item) return;
      e.preventDefault();
      const file = item.getAsFile();
      if (file) onStartFromFile(file);
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, [onStartFromFile]);

  return (
    <div>
      <div className="workspace-heading">
        <h1>학생의 생각에서,<br />다음 배움과 질문 영수증으로.</h1>
        <p>
          초·중·고 2022 개정 <strong>{core.counts.standards}개 성취기준</strong>과{' '}
          <strong>{core.counts.typesTotal.toLocaleString()}개 검증 세부유형</strong>을 바탕으로,
          교사 주도(H) 아래 출발점 진단(S), 수업 실행(T), 사고 드러내기(E), 맞춤 피드백(P), 성찰·문항 재구성(S)을 한 흐름으로 잇습니다.
        </p>
        <div className="home-updates-row">
          <a
            href="/updates"
            className="home-updates-link"
            onClick={(e) => {
              if (
                onOpenUpdates &&
                !e.metaKey &&
                !e.ctrlKey &&
                !e.shiftKey &&
                !e.altKey &&
                e.button === 0
              ) {
                e.preventDefault();
                onOpenUpdates();
              }
            }}
          >
            <Sparkles size={15} aria-hidden="true" />
            <span>업데이트 내역</span>
            <span aria-hidden="true">·</span>
            <span className="home-updates-link-ver">v{CURRENT_VERSION}</span>
            <ChevronRight size={15} aria-hidden="true" />
          </a>
        </div>
      </div>

      {!userEmail && onGoogleLogin && (
        <section className="home-login-strip" aria-label="교사 계정 로그인">
          <div className="home-login-strip-head">
            <div>
              <strong style={{ fontSize: 15, color: 'var(--ink)' }}>교사 계정으로 시작하면 사례·영수증·제출함이 자동 동기화됩니다</strong>
              <p className="hint" style={{ margin: '2px 0 0' }}>
                로그인하지 않아도 아래에서 바로 체험할 수 있습니다.
              </p>
            </div>
          </div>
          <Button
            label={authBusy ? 'Google 로그인 이동 중...' : 'Google 계정으로 교사 로그인'}
            variant="secondary"
            size="lg"
            width="100%"
            icon={<LogIn size={16} />}
            isLoading={authBusy}
            onClick={onGoogleLogin}
          />
        </section>
      )}

      <div className="home-grid">
        <section
          className={`start-card ${dragging ? 'is-dragging' : ''}`}
          aria-labelledby="start-card-title"
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDragging(false);
            }
          }}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            const f = Array.from(e.dataTransfer.files || []).find((x) => x.type.startsWith('image/'));
            if (f) onStartFromFile(f);
          }}
        >
          <h2 id="start-card-title">어떤 학생 풀이나<br />핵심 문제를 살펴볼까요?</h2>
          <p>문제나 학생 풀이 사진을 올리면 자르기 후 바로 진단을 시작합니다.</p>

          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onStartFromFile(f);
              e.target.value = '';
            }}
          />
          <Button
            label="풀이·문제 사진 올려 시작하기"
            variant="primary"
            size="lg"
            width="100%"
            icon={<Upload size={18} />}
            onClick={() => fileInputRef.current?.click()}
          />

          <div className="paste-zone desktop-only">
            이 화면에서 캡처 이미지를 <strong>Ctrl+V</strong> 또는 <strong>Cmd+V</strong>로 바로 붙여넣어도 시작됩니다.
          </div>

          <div className="home-action-row">
            <Button
              label="사진 없이 직접 입력"
              variant="secondary"
              size="lg"
              icon={<PenLine size={16} />}
              onClick={onStartDirect}
            />
            <Button
              label="중1 유리수 예시 체험"
              variant="ghost"
              size="lg"
              icon={<BookOpen size={16} />}
              onClick={onStartSample}
            />
          </div>

          <p className="hint" style={{ margin: 0 }}>
            학생 실명 대신 번호·별칭을 권장합니다. 업로드한 사진은 설정 기간(7~30일) 후 자동 삭제됩니다.
          </p>
        </section>

        <aside className="journey-card" aria-labelledby="journey-card-title">
          <h2 id="journey-card-title">H-STEPS 5단계 학습 흐름</h2>

          <div className="hsteps-human-callout">
            <HStepsIcon stage="human" size={40} className="hsteps-callout-icon" />
            <div style={{ minWidth: 0 }}>
              <div className="row" style={{ gap: 6, marginBottom: 2 }}>
                <span className="hsteps-letter-pill is-human" aria-hidden="true">H</span>
                <strong style={{ fontSize: 14, color: 'var(--ink)' }}>Human · 교사 주도</strong>
              </div>
              <p className="hsteps-callout-desc">
                H는 Human(교사 주도)을 뜻합니다. AI가 진단 질문과 문항을 제안하되, 핵심 문제 선정·수업 실행·피드백 최종 결정은 언제나 선생님이 주도합니다.
              </p>
            </div>
          </div>

          <ol className="journey-steps">
            <li className="journey-step-row">
              <HStepsIcon stage="scan" size={38} />
              <div className="journey-step-body">
                <strong>
                  <span className="hsteps-letter-pill" aria-hidden="true">S</span> 출발점 진단 (Scan)
                </strong>
                <p>핵심 문제의 선수 개념과 확인 질문, 학생 반응(○·△·✕)을 점검합니다.</p>
              </div>
            </li>
            <li className="journey-step-t-item">
              <a
                href={safeTeachingUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="journey-step-t-link"
                aria-label={`T 수업 실행: ${safeTeachingLabel} 새 탭으로 열기`}
              >
                <HStepsIcon stage="teaching" size={38} />
                <div className="journey-step-body">
                  <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                    <strong>
                      <span className="hsteps-letter-pill is-teaching" aria-hidden="true">T</span> 수업 실행 (Teaching)
                    </strong>
                    <span className="meta-tag journey-step-t-pill">
                      <span>{safeTeachingLabel} 열기</span>
                      <ExternalLink size={12} aria-hidden="true" />
                    </span>
                  </div>
                  <p>
                    출발점 진단 결과를 바탕으로 선생님이 직접 개념 수업을 진행하는 단계입니다. 누르면 계정별 연동 수업 도구(기본 ATIMATH)가 새 탭으로 열립니다.
                  </p>
                </div>
              </a>
            </li>
            <li className="journey-step-row">
              <HStepsIcon stage="express" size={38} />
              <div className="journey-step-body">
                <strong>
                  <span className="hsteps-letter-pill is-express" aria-hidden="true">E</span> 사고 드러내기 (Express)
                </strong>
                <p>학생 풀이 원응답 인용 근거와 3대 질문, 한 단계 쉬운 사다리 질문을 만듭니다.</p>
              </div>
            </li>
            <li className="journey-step-row">
              <HStepsIcon stage="feedback" size={38} />
              <div className="journey-step-body">
                <strong>
                  <span className="hsteps-letter-pill is-feedback" aria-hidden="true">P</span> 맞춤 피드백 (Personalized)
                </strong>
                <p>출발점 반응과 풀이 진단을 묶어 구체적인 문제해결 전략을 처방합니다.</p>
              </div>
            </li>
            <li className="journey-step-row">
              <HStepsIcon stage="reflect" size={38} />
              <div className="journey-step-body">
                <strong>
                  <span className="hsteps-letter-pill is-reflect" aria-hidden="true">S</span> 메타인지 성찰·문항 재구성 (Self-reflection)
                </strong>
                <p>계통도 배움 지도와 동형·유사·심화 문항(수식·SVG 도형)을 영수증과 QR로 배부합니다.</p>
              </div>
            </li>
          </ol>
        </aside>
      </div>

      <section style={{ marginTop: 32 }} aria-labelledby="recent-cases-title">
        <div className="home-recent-head">
          <h2 id="recent-cases-title" style={{ margin: 0, fontSize: 19, fontWeight: 800 }}>
            이어서 살펴볼 사례
          </h2>
          <Button label="전체 기록·검토큐 보기" variant="ghost" size="lg" onClick={onGoCases} />
        </div>

        {cases.length === 0 ? (
          <div className="card">
            <EmptyState
              title="저장된 사례가 아직 없습니다"
              description="위에서 사진 업로드나 직접 입력으로 첫 번째 질문 영수증 사례를 시작해 보세요."
              isCompact
              actions={
                <Button label="중1 유리수 예시 열기" variant="secondary" size="lg" onClick={onStartSample} />
              }
            />
          </div>
        ) : (
          cases.slice(0, 4).map((c) => {
            const reasons = computeReviewReasons(c);
            const u = c.unitId ? unitMap.get(c.unitId) : null;
            return (
              <article key={c.id} className="case-record">
                <div className="case-record-head">
                  <div className="case-record-info">
                    <div className="row" style={{ gap: 8, marginBottom: 4 }}>
                      <h3 className="case-record-title">{c.title}</h3>
                      {c.studentLabel && <span className="meta-tag muted">학생 {c.studentLabel}</span>}
                      {u && <span className="meta-tag">{u.gradeLabel} {u.name}</span>}
                    </div>
                    <div className="hint">
                      최근 수정 {new Date(c.updatedAt).toLocaleString('ko-KR')}
                    </div>
                  </div>
                  <div className="case-record-actions">
                    {reasons[0] && <Badge label={reasons[0].label} variant="warning" />}
                    <Button label="사례 열기" variant="secondary" size="lg" onClick={() => onOpenCase(c)} />
                  </div>
                </div>
              </article>
            );
          })
        )}
      </section>
    </div>
  );
}
