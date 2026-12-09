import type { FollowUpRecord, ReviewReason, StudentCase } from '../types/domain.ts';

function safeTimestamp(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Computes 00:00:00 KST (UTC+9) for today + `daysOffset`, returned as an ISO UTC string.
 */
function kstMidnightIso(daysOffset: number, baseMs = Date.now()): string {
  const kstMs = baseMs + 9 * 3600_000;
  const d = new Date(kstMs);
  const utcMidnightOfKstDay = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + daysOffset) - 9 * 3600_000;
  return new Date(utcMidnightOfKstDay).toISOString();
}

/**
 * 배움잇다 검토큐(Review Queue) 결정적 계산 엔진 (Fable 5.2 감사 M10, M19, M20 반영).
 * - 목록 열람이나 정렬을 위해 AI를 절대 호출하지 않음
 * - 완료된 재확인 기록도 미숙달(`followup_not_demonstrated`), 도움 조건 미선택, 관찰 대기 검사에 포함
 * - 독립 수행 확인(`independent_check_needed`)은 도움 응답 이후 시점에 완료된 독립 재확인(또는 동일 질문 연결)일 때만 해제
 */
export function computeReviewReasons(c: StudentCase, nowMs = Date.now()): ReviewReason[] {
  const reasons: ReviewReason[] = [];
  const followups = Array.isArray(c.followups) ? c.followups : [];
  const scanQs = Array.isArray(c.scan.result?.questions) ? c.scan.result!.questions : [];
  const expressQs = Array.isArray(c.express.result?.questions) ? c.express.result!.questions : [];
  const allQuestions = [...scanQs, ...expressQs];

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
  const dueFollowup = followups.find(
    (f) => !f.completedAt && safeTimestamp(f.dueAt) > 0 && safeTimestamp(f.dueAt) <= nowMs,
  );
  if (dueFollowup) {
    reasons.push({
      code: 'followup_due',
      label: dueFollowup.checkpoint === 'delayed_7d' ? '1주 후 재확인 시점 도래' : '예정한 재확인 시점 도래',
      targetStage: 'followup',
      priority: 20,
    });
  }

  // 3. 완료된 재확인이 미숙달(partial / needs_check / insufficient_evidence)인 경우 보완 필요
  //    (단, 그보다 나중 시점에 완료된 재확인에서 `demonstrated`를 획득했다면 해소)
  const latestDemonstratedMs = followups.reduce((best, f) => {
    if (f.completedAt && f.observationStatus === 'demonstrated') {
      return Math.max(best, safeTimestamp(f.completedAt));
    }
    return best;
  }, 0);
  const failedFollowup = followups.find(
    (f) =>
      Boolean(f.completedAt) &&
      f.observationStatus !== 'demonstrated' &&
      f.observationStatus !== 'pending' &&
      safeTimestamp(f.completedAt) >= latestDemonstratedMs,
  );
  if (failedFollowup) {
    reasons.push({
      code: 'followup_not_demonstrated',
      label: '재확인 미숙달 · 보완 지도 필요',
      targetStage: 'followup',
      priority: 25,
    });
  }

  // 4. 근거 변경으로 stale 표시된 단계 존재
  const staleStages = Array.isArray(c.staleStages) ? c.staleStages : [];
  if (staleStages.length > 0) {
    reasons.push({
      code: 'evidence_stale',
      label: `근거 변경 재검토 (${staleStages.map((s) => s.toUpperCase()).join('·')})`,
      targetStage: staleStages[0],
      priority: 30,
    });
  }

  // 5. 답변은 기록됐으나 도움 조건(independent/hint/worked_example) 미선택 (완료된 재확인 포함)
  const expressMissingSupport = expressQs.some(
    (q) => Boolean(q.studentResponse?.trim()) && (!q.supportLevel || q.supportLevel === 'unselected'),
  );
  const scanMissingSupport = scanQs.some(
    (q) => Boolean(q.studentResponse?.trim()) && (!q.supportLevel || q.supportLevel === 'unselected'),
  );
  const followupMissingSupport = followups.some(
    (f) =>
      (Boolean(f.completedAt) || Boolean(f.studentResponse?.trim())) &&
      (!f.supportLevel || f.supportLevel === 'unselected'),
  );
  if (expressMissingSupport || scanMissingSupport || followupMissingSupport) {
    reasons.push({
      code: 'support_unconfirmed',
      label: '도움 조건 명시 선택 필요',
      targetStage: expressMissingSupport ? 'express' : scanMissingSupport ? 'scan' : 'followup',
      priority: 40,
    });
  }

  // 6. AI 오류 관찰 제안 미검토 또는 완료된 재확인 관찰 판정 대기
  const pendingObs = (c.express.result?.errorObservations || []).some(
    (o) => !o.teacherDecision || o.teacherDecision === 'pending',
  );
  const pendingFollowupObs = followups.some(
    (f) => Boolean(f.completedAt) && (!f.observationStatus || f.observationStatus === 'pending'),
  );
  if (pendingObs || pendingFollowupObs) {
    reasons.push({
      code: 'observation_pending',
      label: pendingObs ? 'AI 관찰 제안 검토 대기' : '재확인 관찰 판정 필요',
      targetStage: pendingObs ? 'express' : 'followup',
      priority: 50,
    });
  }

  // 7. 힌트/예제 도움으로만 응답한 경우 → 도움 응답 이후 시점에 완료된 독립 재확인 없으면 유지
  const assistedQs = allQuestions.filter(
    (q) =>
      Boolean(q.studentResponse?.trim()) &&
      (q.supportLevel === 'hint' || q.supportLevel === 'worked_example'),
  );
  if (assistedQs.length > 0) {
    const latestAssistedAt = assistedQs.reduce(
      (maxTs, q) => Math.max(maxTs, safeTimestamp(q.responseUpdatedAt)),
      0,
    );
    const allCleared = assistedQs.every((q) => {
      const qTime = safeTimestamp(q.responseUpdatedAt) || latestAssistedAt;
      return followups.some((f) => {
        if (!f.completedAt || f.supportLevel !== 'independent' || f.observationStatus !== 'demonstrated') {
          return false;
        }
        if (f.sourceQuestionId && f.sourceQuestionId !== q.id) return false;
        const completedTs = safeTimestamp(f.completedAt);
        return qTime === 0 || completedTs >= qTime;
      });
    });
    if (!allCleared) {
      reasons.push({
        code: 'independent_check_needed',
        label: '도움 후 수행 · 독립 확인 필요',
        targetStage: 'reflect',
        priority: 60,
      });
    }
  }

  reasons.sort((a, b) => a.priority - b.priority);
  return reasons;
}

function earliestDueFollowupMs(c: StudentCase): number {
  let best = Infinity;
  for (const f of c.followups || []) {
    if (!f.completedAt) {
      const ts = safeTimestamp(f.dueAt);
      if (ts > 0 && ts < best) best = ts;
    }
  }
  return best;
}

export function sortCasesByReviewQueue(
  cases: StudentCase[],
  sortMode: 'review' | 'recent',
  nowMs = Date.now(),
): StudentCase[] {
  if (sortMode === 'recent') {
    return [...cases].sort((a, b) => safeTimestamp(b.updatedAt) - safeTimestamp(a.updatedAt));
  }

  // Precompute reasons and timestamps once per case (O(N), comparator consistency guaranteed)
  const decorated = cases.map((c) => {
    const reasons = computeReviewReasons(c, nowMs);
    const priority = reasons.length ? reasons[0].priority : 999;
    const dueMs = priority === 20 ? earliestDueFollowupMs(c) : Infinity;
    return { c, priority, dueMs, updatedMs: safeTimestamp(c.updatedAt) };
  });

  decorated.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    // Among overdue follow-ups, most overdue first
    if (a.priority === 20 && a.dueMs !== b.dueMs) return a.dueMs - b.dueMs;
    // Same priority: oldest updatedAt first (배움잇다 검토큐 원칙)
    return a.updatedMs - b.updatedMs;
  });

  return decorated.map((d) => d.c);
}

export function createDelayedFollowup(
  caseId: string,
  checkpoint: 'immediate' | 'delayed_7d' | 'custom',
  promptText: string,
  daysOffset?: number,
  meta?: { sourceQuestionId?: string; itemId?: string },
): FollowUpRecord {
  const days = daysOffset ?? (checkpoint === 'delayed_7d' ? 7 : 0);
  const dueAt = days === 0 ? new Date().toISOString() : kstMidnightIso(days);
  return {
    id: crypto.randomUUID(),
    caseId,
    ...(meta?.sourceQuestionId ? { sourceQuestionId: meta.sourceQuestionId } : {}),
    ...(meta?.itemId ? { itemId: meta.itemId } : {}),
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
