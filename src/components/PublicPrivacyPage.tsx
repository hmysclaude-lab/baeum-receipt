import { ArrowLeft, ShieldCheck } from 'lucide-react';
import { Button } from '@astryxdesign/core/Button';

export function PublicPrivacyPage() {
  return (
    <div className="privacy-shell">
      <div className="privacy-inner">
        <div className="privacy-header-row">
          <div className="row" style={{ gap: 10 }}>
            <img src="/icon.svg" alt="" width={32} height={32} />
            <strong>배움잇다 · H-STEPS 질문 영수증</strong>
          </div>
          <Button
            label="워크스페이스로 돌아가기"
            variant="secondary"
            size="lg"
            icon={<ArrowLeft size={15} />}
            onClick={() => {
              window.location.href = '/';
            }}
          />
        </div>

        <article className="card">
          <h1 style={{ margin: '0 0 8px', fontSize: 24, display: 'flex', alignItems: 'center', gap: 10 }}>
            <ShieldCheck size={24} color="var(--accent)" aria-hidden="true" />
            개인정보 처리방침
          </h1>
          <p className="hint" style={{ marginTop: 0, marginBottom: 20 }}>
            시행일: 2026년 12월 11일 · 적용 서비스: 배움잇다 질문 영수증 (교사용 수학 형성평가 워크스페이스)
          </p>

          <h3>1. 수집하는 개인정보 항목 및 목적</h3>
          <p className="hint">
            교사가 Google OAuth 또는 이메일 매직링크로 로그인할 때 교사 계정 식별과 승인 확인, 교사별 데이터 격리(RLS)를
            위해 이메일 주소와 기본 프로필 식별자만 처리합니다.
          </p>

          <h3>2. 학생 개인정보 비수집(실명 금지) 원칙</h3>
          <p className="hint">
            본 서비스는 학생 계정을 생성하거나 학생 실명·학번·연락처를 수집하지 않습니다. 교사는 번호나 별칭만 입력하여
            사례를 구분하며, 해당 구분 값은 외부 AI API 요청에 포함하지 않습니다.
          </p>

          <h3>3. 학생 풀이 사진의 단기 보관 및 자동 파기</h3>
          <p className="hint">
            교사가 업로드한 학생 풀이 사진은 교사 본인만 접근할 수 있는 비공개 Storage에 보관되며, 교사가 설정한 보관
            기간(7~30일, 기본 14일)이 지나면 자동 스케줄러가 영구 삭제합니다. 교사는 화면에서 즉시 삭제할 수도 있습니다.
          </p>

          <h3>4. 공유 영수증 링크 분리 및 개인 API 키 보안</h3>
          <p className="hint">
            학생에게 전달되는 공유 영수증(`/r/:token`)에는 교사용 정답·내부 진단 메모가 포함되지 않으며 30일 후 만료됩니다.
            교사가 선택적으로 등록한 개인 AI API 키는 서버에서 HKDF 및 AES-256-GCM으로 암호화 저장되며 브라우저에 노출되지
            않습니다.
          </p>

          <h3>5. 교사 음성 받아쓰기</h3>
          <p className="hint">
            교사가 마이크 버튼을 누른 동안의 음성은 받아쓰기를 위해 Google Cloud Vertex AI로 전송되며, 음성 파일은 서버에
            저장하지 않습니다. 받아쓴 글자만 교사가 확인한 뒤 학생 기록에 남습니다. 학생 실명 대신 번호·별칭으로 불러
            주세요.
          </p>

          <h3>6. 교사용 AI 작업 결과</h3>
          <p className="hint">
            접수한 AI 작업은 서버에서 처리하며, 해당 교사 계정으로 로그인하면 진행 상황과 결과를 확인할 수 있습니다.
            작업이 끝나면 처리용 입력을 지우고, 알림과 결과는 완료 시점부터 7일간 보관합니다.
            사례에 적용한 결과는 사례 기록에 남습니다. 사례를 삭제하면 해당 사례의 AI 작업과 알림도 삭제합니다.
          </p>

          <h3>7. 계정 삭제 및 파기</h3>
          <p className="hint" style={{ marginBottom: 0 }}>
            교사는 로그아웃 시 기기 로컬 캐시를 즉시 비울 수 있으며, 계정 및 저장된 사례의 영구 삭제는 서비스 관리자에게
            요청하여 처리할 수 있습니다.
          </p>
        </article>
      </div>
    </div>
  );
}
