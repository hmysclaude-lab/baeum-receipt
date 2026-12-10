import type { AccountAccessState } from '../types/domain.ts';

/** Title for the banner a signed-in but not-yet-usable account sees. */
export function accessStateTitle(state: AccountAccessState | undefined): string {
  if (state === 'rejected') return '가입 신청이 승인되지 않았습니다';
  if (state === 'unconfirmed') return '이메일 확인이 필요합니다';
  return '가입 신청이 접수되었습니다 · 마스터 승인 대기 중';
}

/** Explanation shown with that banner and on the settings account card. */
export function accessStateMessage(state: AccountAccessState | undefined): string {
  if (state === 'rejected') {
    return '마스터 계정이 이 계정의 사용을 승인하지 않았습니다. 다른 계정으로 로그인하거나 마스터에게 다시 승인을 요청해 주세요.';
  }
  if (state === 'unconfirmed') {
    return '가입한 이메일함에서 확인 링크를 누른 뒤 다시 로그인해 주세요. 확인이 끝나면 가입 신청이 마스터에게 전달됩니다.';
  }
  return '마스터 계정이 승인하면 AI 기능과 사례 동기화를 바로 쓸 수 있습니다. 승인 후 「승인 상태 확인」을 누르거나 새로고침해 주세요.';
}
