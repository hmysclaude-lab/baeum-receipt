/**
 * Public, cumulative update history shown on the 업데이트 내역 page (teacher menu and `/updates`).
 * Started 2026-12-10; earlier releases are not back-filled (user decision).
 *
 * Rules: prepend a new entry, never rewrite a published one. Versions are calendar versions
 * `YYYY.MM.DD.n` (n = that day's release number, from 1). Write for teachers: what they can do now, in plain
 * words, with no internal names. List only what is live in production when the entry ships.
 */
export type ReleaseCategory = '새 기능' | '개선' | '오류 수정';

export interface ReleaseNote {
  version: string;
  /** ISO date, `YYYY-MM-DD` (Korea time). */
  date: string;
  category: ReleaseCategory;
  title: string;
  changes: readonly string[];
  note?: string;
}

export const RELEASE_CATEGORIES: readonly ReleaseCategory[] = ['새 기능', '개선', '오류 수정'];

export const RELEASE_NOTES: readonly ReleaseNote[] = [
  {
    version: '2026.12.10.1',
    date: '2026-12-10',
    category: '새 기능',
    title: '메모장에서 선택한 필기의 크기를 바꿀 수 있고, 업데이트 내역을 한곳에서 볼 수 있습니다',
    changes: [
      '메모장에서 「선택」으로 필기를 고른 뒤 선택 상자의 모서리 손잡이를 끌면 크기가 커지고 작아집니다. 반대쪽 모서리는 제자리에 있고 가로·세로 비율은 그대로 유지되며, Shift를 누른 채 끌면 가로와 세로를 따로 조절합니다.',
      '태블릿과 휴대폰에서는 선택 상자 안에서 두 손가락을 벌리거나 오므려 선택한 필기만 키우고 줄일 수 있습니다. 상자 밖에서 두 손가락을 쓰면 지금처럼 화면이 확대됩니다.',
      '크기를 바꾸면 펜·형광펜 굵기와 글자 크기도 함께 바뀌어 필기 모양이 그대로 유지됩니다. 학생 풀이 메모장과 선생님이 함께 필기하는 화면에서도 똑같이 쓸 수 있고, 실행 취소 한 번으로 되돌립니다.',
      '「선택」 상태에서 메모장에 넣은 글자를 두 번 누르면(마우스는 두 번 클릭) 바로 고칠 수 있습니다. 손가락과 펜에서도 됩니다.',
      '새로 생긴 「업데이트 내역」에서 새 기능과 개선 내용을 최신순으로 확인할 수 있습니다. 로그인하지 않아도 열립니다.',
    ],
  },
];

export const CURRENT_VERSION: string = RELEASE_NOTES[0].version;

/** `2026-12-10` → `2026.12.10` for display. */
export function formatReleaseDate(date: string): string {
  return date.split('-').join('.');
}
