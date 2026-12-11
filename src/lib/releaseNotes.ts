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
    version: '2026.12.11.2',
    date: '2026-12-11',
    category: '개선',
    title: '동형문항의 문장과 그림을 원하는 방향으로 고칠 수 있습니다',
    changes: [
      '동형문항을 한 개 만들거나 네 종류를 한꺼번에 만들 때 「요청 사항」에 바꾸고 싶은 점을 적어 보세요. 수학 그림으로 표현하기 어려운 장면은 글로 설명합니다.',
      '「문항 수정하기」에서 문장이나 그림을 고쳐 달라고 한 뒤 원래 문항과 수정안을 비교하세요. 「바꾸기」를 눌러야 반영되며, 이미 발급한 영수증은 그대로입니다.',
      '「그림 다시 그리기」에서 눈금이나 색칠할 부분을 지정할 수 있습니다. 고리처럼 가운데가 빈 영역은 안쪽을 비워서 그립니다.',
      '새 문항은 배점 없이 시작합니다. 점수가 필요하면 「배점 넣기」를 켜고, 문항별로 2·3·4점 중에서 고를 수 있습니다.',
      '수식의 대문자와 단위는 곧은 글씨로, 소문자 변수는 기울인 글씨로 표시합니다. 선생님 화면에서는 처음 올린 문제 사진도 다시 볼 수 있습니다.',
    ],
  },
  {
    version: '2026.12.11.1',
    date: '2026-12-11',
    category: '새 기능',
    title: '문항이 시험지 모양으로 나오고, 숫자만 바꾼 문제를 만들 수 있으며, 사진으로 넣은 문제가 끝까지 남습니다',
    changes: [
      '재구성 문항이 시험지처럼 보입니다. 문항 번호와 배점, (가)(나) 조건이나 <보기> 상자, 그림, ①~⑤ 선택지가 한 문항으로 묶여 선생님 화면, 학생 영수증과 풀이 메모장, 인쇄물에 같은 모양으로 나옵니다.',
      'AI가 만드는 문항은 5지선다 또는 단답형입니다. 서술형은 답 형식에서 직접 고를 때만 만들고, 문항 직접 수정에서 배점과 조건·보기 상자도 고칠 수 있습니다.',
      '문항 재구성에 「숫자만 바꾸기」가 생겼습니다. 문장과 풀이 방법은 그대로 두고 숫자만 바꾸며, 바뀐 숫자에 맞는 도형과 그래프를 새로 그립니다.',
      '그림이 문제의 수치와 맞는지 검사하고, 통과하지 못하면 한 번 더 그립니다. 그래도 안 되면 이유를 알려 주며 「그림 다시 그리기」나 「원본 그림으로 그리기」로 다시 시도할 수 있습니다.',
      '「그림 편집」에서 글자 위치를 옮기고 글자를 더할 수 있습니다. 「수치 바꾸기」로 점의 위치, 그래프의 식, 그림에 적힌 수를 함께 고치면 그림 검사를 거친 뒤 적용됩니다.',
      '사진으로 넣은 문제를 AI가 읽어 글과 그림으로 사례에 저장합니다. 뒤 단계에서 사진을 다시 올리지 않아도 그 문제로 동형문항을 만들 수 있고, 읽은 내용은 「AI가 사진에서 읽음 · 확인 전」으로 표시되어 언제든 고칠 수 있습니다.',
      '문제 사진 없이 풀이 사진만 올렸을 때는 풀이 사진에 함께 찍힌 문제를 읽어 씁니다.',
      '사례를 다시 열거나 화면을 새로 고쳐도 보관 기간 안의 사진은 다시 나타납니다. 보관 기간이 지난 사진은 사라지지만 읽어 둔 문제는 그대로 남습니다.',
    ],
  },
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
