import type { FollowUpRecord, ReviewReason, StudentCase } from '../types/domain.ts';

/**
 * 배움잇다 검토큐(Review Queue) 결정적 계산 엔진.
 * 목록 열람이나 정렬을 위해 AI를 절대 호출하지 않으며, 저장된 사례 상태만으로 우선순위 사유를 계산합니다.
 */
export function computeReviewReasons(c: StudentCase, nowMs = Date.now()): ReviewReason[] {
  const reasons: ReviewReason[] = [];

  // 1. 원문(손글씨 전사) 미확인
  if (c.express.result?.transcript && !c.express.result.transcriptConfirmed && !c.sourceConfirmed) {
    reasons.push({
      code: 'source_unconfirmed',
      label: '전사 원문 확인 필요',
      targetStage: 'express',
      priority: 10,
    });
  }

  // 2. 예정된 지연 재확인 시점 도래 (학습 직후 / 1주 후)
  const dueFollowup = c.followups.find(
    (f) => !f.completedAt && new Date(f.dueAt).getTime() <= nowMs,
  );
  if (dueFollowup) {
    reasons.push({
      code: 'followup_due',
      label: dueFollowup.checkpoint === 'delayed_7d' ? '1주 후 재확인 시점 도래' : '예정한 재확인 시점 도래',
      targetStage: 'followup',
      priority: 20,
    });
  }

  // 3. 근거 변경으로 stale 표시된 단계 존재
  if (c.staleStages.length > 0) {
    reasons.push({
      code: 'evidence_stale',
      label: `근거 변경 재검토 (${c.staleStages.map((s) => s.toUpperCase()).join('·')})`,
      targetStage: c.staleStages[0],
      priority: 30,
    });
  }

  // 4. 답변은 기록됐으나 도움 조건(independent/hint/worked_example) 미선택
  const allQuestions = [
    ...(c.scan.result?.questions || []),
    ...(c.express.result?.questions || []),
  ];
  const hasUnselectedSupport = allQuestions.some(
    (q) => Boolean(q.studentResponse?.trim()) && (!q.supportLevel || q.supportLevel === 'unselected'),
  );
  if (hasUnselectedSupport) {
    reasons.push({
      code: 'support_unconfirmed',
      label: '도움 조건 명시 선택 필요',
      targetStage: c.express.result?.questions.some(
        (q) => Boolean(q.studentResponse?.trim()) && (!q.supportLevel || q.supportLevel === 'unselected'),
      )
        ? 'express'
        : 'scan',
      priority: 40,
    });
  }

  // 5. AI 오류 관찰 제안 미검토
  const pendingObs = (c.express.result?.errorObservations || []).some(
    (o) => !o.teacherDecision || o.teacherDecision === 'pending',
  );
  if (pendingObs) {
    reasons.push({
      code: 'observation_pending',
      label: 'AI 관찰 제안 검토 대기',
      targetStage: 'express',
      priority: 50,
    });
  }

  // 6. 힌트/예제 도움으로만 응답한 경우 → 독립 수행 재확인 필요
  const onlyAssisted = allQuestions.some(
    (q) =>
      Boolean(q.studentResponse?.trim()) &&
      (q.supportLevel === 'hint' || q.supportLevel === 'worked_example'),
  );
  const hasCompletedIndependentFollowup = c.followups.some(
    (f) => Boolean(f.completedAt) && f.supportLevel === 'independent' && f.observationStatus === 'demonstrated',
  );
  if (onlyAssisted && !hasCompletedIndependentFollowup) {
    reasons.push({
      code: 'independent_check_needed',
      label: '도움 후 수행 · 독립 확인 필요',
      targetStage: 'reflect',
      priority: 60,
    });
  }

  reasons.sort((a, b) => a.priority - b.priority);
  return reasons;
}

export function sortCasesByReviewQueue(cases: StudentCase[], sortMode: 'review' | 'recent', nowMs = Date.now()): StudentCase[] {
  const list = [...cases];
  if (sortMode === 'recent') {
    return list.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }
  return list.sort((a, b) => {
    const ra = computeReviewReasons(a, nowMs);
    const rb = computeReviewReasons(b, nowMs);
    const pa = ra.length ? ra[0].priority : 999;
    const pb = rb.length ? rb[0].priority : 999;
    if (pa !== pb) return pa - pb;
    // 같은 우선순위에서는 마지막 수정이 오래된 순서 (배움잇다 검토큐 원칙)
    return Date.parse(a.updatedAt) - Date.parse(b.updatedAt);
  });
}

export function createDelayedFollowup(
  caseId: string,
  checkpoint: 'immediate' | 'delayed_7d' | 'custom',
  promptText: string,
  daysOffset?: number,
): FollowUpRecord {
  const days = daysOffset ?? (checkpoint === 'delayed_7d' ? 7 : 0);
  const dueAt = new Date(Date.now() + days * 86400_000).toISOString();
  return {
    id: `fu_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    caseId,
    checkpoint,
    dueAt,
    completedAt: null,
    promptText,
    studentResponse: '',
    supportLevel: 'unselected',
    observationStatus: 'pending',
    teacherNote: '',
    createdAt: new Date().toISOString(),
  };
}
