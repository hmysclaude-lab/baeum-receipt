import { useRef, useState } from 'react';
import { BookOpen, PenLine, Upload } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import type { CurriculumCoreData, HStepsStage, StudentCase } from '../types/domain.ts';
import { computeReviewReasons } from '../lib/reviewQueue.ts';

export function HomeView({
  core,
  cases,
  onStartFromFile,
  onStartDirect,
  onStartSample,
  onOpenCase,
  onGoCases,
}: {
  core: CurriculumCoreData;
  cases: StudentCase[];
  onStartFromFile: (file: File) => void;
  onStartDirect: () => void;
  onStartSample: () => void;
  onOpenCase: (c: StudentCase, stage?: HStepsStage) => void;
  onGoCases: () => void;
}) {
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const unitMap = new Map(core.units.map((u) => [u.id, u]));

  return (
    <div
      onPaste={(e) => {
        const item = Array.from(e.clipboardData?.items || []).find(
          (i) => i.kind === 'file' && i.type.startsWith('image/'),
        );
        if (!item) return;
        e.preventDefault();
        const file = item.getAsFile();
        if (file) onStartFromFile(file);
      }}
    >
      <div className="workspace-heading">
        <h1>학생의 생각에서,<br />다음 배움과 질문 영수증으로.</h1>
        <p>
          초·중·고 2022 개정 <strong>{core.counts.standards}개 성취기준</strong>과{' '}
          <strong>{core.counts.typesTotal.toLocaleString()}개 검증 세부유형</strong>을 바탕으로,
          출발점 진단(S), 사고 드러내기(E), 맞춤 피드백(P), 동형문항 성찰(S)을 한 흐름으로 잇습니다.
        </p>
      </div>

      <div className="home-grid">
        <section
          className={`start-card ${dragging ? 'is-dragging' : ''}`}
          aria-labelledby="start-card-title"
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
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

          <div className="row" style={{ justifyContent: 'space-between', marginTop: 2 }}>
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
          <h2 id="journey-card-title">H-STEPS 4단계 진단 흐름</h2>
          <ol className="journey-steps">
            <li>
              <span className="badge-l" aria-hidden="true">S</span>
              <div>
                <strong>출발점 진단 (Scan)</strong>
                <p>핵심 문제의 선수 개념과 확인 질문, 학생 반응(○·△·✕)을 점검합니다.</p>
              </div>
            </li>
            <li>
              <span className="badge-l" aria-hidden="true">E</span>
              <div>
                <strong>사고 드러내기 (Express)</strong>
                <p>학생 풀이 원응답 인용 근거와 3대 질문, 한 단계 쉬운 사다리 질문을 만듭니다.</p>
              </div>
            </li>
            <li>
              <span className="badge-l" aria-hidden="true">P</span>
              <div>
                <strong>맞춤 피드백 (Personalized)</strong>
                <p>출발점 반응과 풀이 진단을 묶어 구체적인 문제해결 전략을 처방합니다.</p>
              </div>
            </li>
            <li>
              <span className="badge-l" aria-hidden="true">S</span>
              <div>
                <strong>메타인지 성찰과 문항 재구성</strong>
                <p>계통도 배움 지도와 동형·유사·심화 문항(수식·SVG 도형)을 영수증과 QR로 배부합니다.</p>
              </div>
            </li>
          </ol>
        </aside>
      </div>

      <section style={{ marginTop: 32 }} aria-labelledby="recent-cases-title">
        <div className="row" style={{ justifyContent: 'space-between', marginBottom: 14 }}>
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
