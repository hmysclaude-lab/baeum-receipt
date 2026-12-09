import { useState } from 'react';
import { ArrowRight, Sparkles, Upload } from 'lucide-react';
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
        <span className="workspace-eyebrow">배움잇다 × H-STEPS 질문 영수증</span>
        <h1>학생의 생각에서,<br />다음 배움과 질문 영수증으로.</h1>
        <p>
          초·중·고 2022 개정 <strong>{core.counts.standards}개 성취기준</strong>과{' '}
          <strong>{core.counts.typesTotal.toLocaleString()}개 검증 세부유형</strong>을 바탕으로,
          출발점 진단(S) → 사고 드러내기(E) → 맞춤 피드백(P) → 동형문항 성찰(S)을 한 흐름으로 잇습니다.
        </p>
      </div>

      <div className="home-grid">
        <section
          className={`start-card ${dragging ? 'is-dragging' : ''}`}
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
          <h2>어떤 학생 풀이나<br />핵심 문제를 살펴볼까요?</h2>
          <p>문제나 학생 풀이 사진을 올리면 자르기 후 바로 S·E 진단을 시작해요.</p>

          <label
            className="primary"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
              minHeight: 54,
              borderRadius: 16,
              background: 'var(--workspace-blue)',
              color: '#ffffff',
              fontWeight: 750,
              fontSize: 16,
              cursor: 'pointer',
            }}
          >
            <Upload size={18} /> 풀이·문제 사진 올려 시작하기
            <input
              type="file"
              accept="image/*"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) onStartFromFile(f);
                e.target.value = '';
              }}
            />
          </label>

          <div className="paste-zone">
            이 화면에서 캡처 이미지를 <strong>Ctrl+V / ⌘V</strong>로 바로 붙여넣어도 시작돼요
          </div>

          <div className="row" style={{ justifyContent: 'space-between', marginTop: 4 }}>
            <button type="button" className="text-button" onClick={onStartDirect}>
              사진 없이 직접 입력해 시작하기 <ArrowRight size={15} />
            </button>
            <button type="button" className="sm" onClick={onStartSample}>
              <Sparkles size={14} /> 전체 예시 체험 (중1 유리수)
            </button>
          </div>
          <p className="hint" style={{ margin: 0, textAlign: 'center' }}>
            학생 실명 대신 번호·별칭을 권장해요 · 사진은 설정 기간(7~30일) 후 자동 삭제됩니다.
          </p>
        </section>

        <aside className="journey-card">
          <span className="workspace-eyebrow" style={{ fontSize: 12, marginBottom: 8 }}>H-STEPS × 배움잇다</span>
          <h2>한 번의 오답에서<br />배움의 연결을 찾아요.</h2>
          <ol className="journey-steps">
            <li>
              <span className="badge-l" style={{ color: 'var(--scan)' }}>S</span>
              <div>
                <strong>출발점 진단 · Scan</strong>
                <p>핵심 문제의 선수 개념과 확인 질문·반응(○△✕)을 점검해요.</p>
              </div>
            </li>
            <li>
              <span className="badge-l" style={{ color: 'var(--express)' }}>E</span>
              <div>
                <strong>사고 드러내기 · Express</strong>
                <p>원응답 인용 근거와 3대 질문, 한 단계 쉬운 사다리 질문을 만들어요.</p>
              </div>
            </li>
            <li>
              <span className="badge-l" style={{ color: 'var(--feedback)' }}>P</span>
              <div>
                <strong>맞춤 피드백 · Personalized</strong>
                <p>Scan 반응과 E 진단을 묶어 구체적 문제해결 전략을 처방해요.</p>
              </div>
            </li>
            <li>
              <span className="badge-l" style={{ color: 'var(--reflect)' }}>S</span>
              <div>
                <strong>메타인지 성찰 · 동형문항 재구성</strong>
                <p>계통도 배움 지도와 동형·유사·심화 문항(KaTeX·SVG 도형)을 영수증·QR로 배부해요.</p>
              </div>
            </li>
          </ol>
        </aside>
      </div>

      <section style={{ marginTop: 36 }}>
        <div className="row" style={{ justifyContent: 'space-between', marginBottom: 14 }}>
          <h2 style={{ margin: 0, fontSize: 20, fontWeight: 800 }}>이어서 살펴볼 사례</h2>
          <button type="button" className="text-button" onClick={onGoCases}>
            전체 기록 · 검토큐 <ArrowRight size={15} />
          </button>
        </div>

        {cases.length === 0 ? (
          <div className="card" style={{ textAlign: 'center', padding: 30 }}>
            <strong style={{ display: 'block', marginBottom: 6 }}>아직 저장된 사례가 없어요.</strong>
            <p className="hint" style={{ margin: 0 }}>위에서 사진 또는 직접 입력으로 첫 번째 질문 영수증 사례를 시작해 보세요.</p>
          </div>
        ) : (
          cases.slice(0, 4).map((c) => {
            const reasons = computeReviewReasons(c);
            const u = c.unitId ? unitMap.get(c.unitId) : null;
            return (
              <div key={c.id} className="case-record" style={{ cursor: 'pointer' }} onClick={() => onOpenCase(c)}>
                <div className="case-record-head">
                  <div>
                    <div className="row" style={{ gap: 8, marginBottom: 4 }}>
                      <strong style={{ fontSize: 16 }}>{c.title}</strong>
                      {c.studentLabel && <span className="pill muted">학생 {c.studentLabel}</span>}
                      {u && <span className="pill">{u.gradeLabel} {u.name}</span>}
                    </div>
                    <span className="hint">
                      최근 수정 {new Date(c.updatedAt).toLocaleString('ko-KR')}
                    </span>
                  </div>
                  <div className="row" style={{ gap: 6 }}>
                    {reasons[0] && <span className="pill warn">{reasons[0].label}</span>}
                    <span style={{ fontWeight: 700, color: 'var(--accent)', fontSize: 13.5 }}>열기 →</span>
                  </div>
                </div>
              </div>
            );
          })
        )}
      </section>
    </div>
  );
}
