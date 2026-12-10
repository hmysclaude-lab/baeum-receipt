import assert from 'node:assert/strict';
import { studentNotesPlan } from './student-notes-plan.mjs';

// Each gesture starts with the same diagonal on page one. Its box is 200 × 120 in paper units.
const initial = { minX: 400, minY: 240, maxX: 600, maxY: 360 };
const examples = [
  // corner, factor, expected bounds after release
  ['nw', 1.5, [300, 180, 600, 360]], ['nw', 0.5, [500, 300, 600, 360]],
  ['ne', 1.5, [400, 180, 700, 360]], ['ne', 0.5, [400, 300, 500, 360]],
  ['sw', 1.5, [300, 240, 600, 420]], ['sw', 0.5, [500, 240, 600, 300]],
  ['se', 1.5, [400, 240, 700, 420]], ['se', 0.5, [400, 240, 500, 300]],
];

export function padUpdatesPlan() {
  return {
    fixtures: {
      paper: { width: 1000, heightPerPage: 600 },
      studentPen: { points: [{ x: 400, y: 240 }, { x: 600, y: 360 }], width: 4 },
      highlighters: [4, 18],
      fontSize: 27,
      contexts: ['같은 QA 사례의 S·E를 연 비로그인 학생', '같은 S를 연 로그인 교사', '인증 저장소가 빈 공개 페이지 방문자'],
    },
    corners: examples.map(([corner, factor, bounds]) => ({ corner, factor, bounds, width: 4 * factor })),
    checks: [
      { id: 'handles', action: '선택 도구에서 네 모서리를 마우스·펜·터치로 잡고 각각 확대·축소한다. 누른 채 중간 상태도 읽는다.', expect: '반대 꼭짓점 고정. 미리보기 동안 저장 0건, 놓은 뒤 update 1건. 좌표·굵기는 corners 표와 일치하고 비선택 획은 유지된다.' },
      { id: 'shift-text', action: 'SE 손잡이를 끄는 도중 Shift를 누르고 뗀다. 펜만 고른 경우와 글자를 함께 고른 경우를 비교한다.', expect: '펜만 가로 2.25배·세로 1배로 늘리면 끝점 (850,360), 굵기 4→6. 글자가 있으면 균등 배율을 유지하고 2배일 때 글자 27→54, 허용 범위는 8~120이다.' },
      { id: 'limits', action: '옛·새 형광펜을 4배 및 ¼배로 조절한다. 한 쪽과 두 쪽 종이에서 모서리를 경계 너머·고정점을 지나도록 끈다.', expect: '옛 굵기 4→9.9 또는 1, 새 굵기 18→72 또는 10. 펜 굵기 0.5~120, 뒤집힘 없음, 긴 변 최소 8, 모든 점이 1000×(600×쪽 수) 안이다.' },
      { id: 'pinch', action: '펜 전용 모드 켬·끔 각각에서 두 손가락 모두 상자 안, 한 손가락만 밖, 둘 다 밖을 시도한다. 안에서는 중심 이동도 함께 준다.', expect: '안에서는 거리 100→150이면 선택 크기·굵기 1.5배, 중점 이동량만큼 평행이동, 화면 배율 유지. 밖에서는 화면 배율만 변하고 저장된 획·이력은 같다.' },
      { id: 'undo-cancel', action: '손잡이를 누르고 그대로 놓기, Esc, pointercancel, 손잡이를 끌던 중 두 번째 손가락 접촉, 완료 후 실행 취소·다시 실행을 점검한다.', expect: '변화 없는 제스처와 취소는 update 0건. 핀치로 전환할 때 이전 미리보기를 버린다. 실행 취소·다시 실행 각 1번으로 전후 값이 복원된다.' },
      { id: 'live', action: '학생이 자기 획을 키우고 교사가 같은 학생 획을 줄인다. 학생은 교사 획에 같은 조작을 시도한다. S↔E 이동 및 새로고침 후 제출함을 연다.', expect: '상대 화면과 저장 상태의 좌표·굵기 일치. 학생의 교사 획 조작은 무변경. 획 수·ID·작성자·시간·비선택 획 유지, 제출함 요약 획 수도 동일하다.' },
      { id: 'editing', action: '탭·Shift 추가 선택, 범위 선택, 이동, 복제·붙여넣기, 지우개, 글자 더블탭 편집과 전체 화면에서 손잡이를 다시 사용한다.', expect: '기존 도구 동작 유지. 모서리의 포인터가 축에 맞는 resize 커서이며 실제 누를 지점이 보이고 도구 막대에 가리지 않는다.' },
      { id: 'updates', action: '빈 컨텍스트에서 /updates 직접 방문·새로고침, /updates/·/update 원응답, 교사 메뉴와 홈 링크를 점검한다.', expect: '공개 200·인증/API 호출 0건, 나머지 두 경로 404. 세 진입점에서 현재 버전·수량·최신순 카드·날짜·분류·변경 목록이 동일하다. 제목 포커스·주 랜드마크 1개·인쇄 가독성을 확인한다.' },
      { id: 'layout', action: '모바일 세로·가로에서 메모장·교사 메뉴·공개 내역을 확인하고 데스크톱에서 마우스와 Shift를 점검한다.', expect: '문서 가로 넘침 0, 가려지는 손잡이·메뉴 항목 0, 내역 본문 16px 이상, 처리되지 않은 페이지 오류 0.' },
    ],
    matrix: studentNotesPlan().matrix,
    desktop: { width: 1366, height: 1024, browsers: ['Chrome', 'WebKit'] },
    publicOrigins: ['https://baeum-receipt.baeum-receipt.workers.dev', 'https://re.atimath.app'],
  };
}

// For the page-one fixture at 100% zoom. Include the 8 CSS px handle padding in the
// starting point, but use only the change in stroke bounds for the drag distance.
export async function dragFixtureCorner(page, canvas, example, { beforeRelease } = {}) {
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  assert.ok(box && box.width > 0 && box.height > 0, 'Canvas must be visible');
  const east = example.corner.endsWith('e');
  const south = example.corner.startsWith('s');
  const startX = east ? initial.maxX : initial.minX;
  const startY = south ? initial.maxY : initial.minY;
  const [minX, minY, maxX, maxY] = example.bounds;
  const from = {
    x: box.x + startX * box.width / 1000 + (east ? 8 : -8),
    y: box.y + startY * box.height / 600 + (south ? 8 : -8),
  };
  assert.ok(await canvas.evaluate((el, p) => document.elementFromPoint(p.x, p.y) === el, from),
    'Selection handle is outside the visible canvas or covered');
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  try {
    await page.mouse.move(from.x + ((east ? maxX : minX) - startX) * box.width / 1000,
      from.y + ((south ? maxY : minY) - startY) * box.height / 600, { steps: 6 });
    if (beforeRelease) await beforeRelease();
  } finally {
    await page.mouse.up();
  }
}

// The caller has selected the two-point studentPen on a fresh QA note. readWorkspace
// reads the authenticated teacher workspace; it never derives expected points from the canvas.
export async function checkLiveCorner({ page, canvas, example, strokeId, readWorkspace, item = 'problem' }) {
  const before = await readWorkspace();
  const strokes = before.state.items[item].strokes;
  const original = strokes.find(s => s.id === strokeId);
  assert.ok(original, 'Selected QA stroke is missing');
  const fixture = padUpdatesPlan().fixtures.studentPen;
  assert.deepEqual(original.points, fixture.points);
  assert.equal(original.width, fixture.width);
  await dragFixtureCorner(page, canvas, example, {
    beforeRelease: async () => {
      const preview = await readWorkspace();
      assert.deepEqual(preview.state.items[item].strokes, strokes, 'Drag preview was persisted');
      assert.deepEqual(preview.log, before.log);
    },
  });
  const deadline = Date.now() + 8000;
  let after = await readWorkspace();
  while (after.log.length === before.log.length && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 150));
    after = await readWorkspace();
  }
  const ops = after.log.slice(before.log.length).map(entry => entry.op);
  assert.deepEqual(ops.map(op => [op.kind, op.item]), [['update', item]]);
  assert.deepEqual(ops[0].strokes.map(s => s.id), [strokeId]);
  const stored = after.state.items[item].strokes;
  assert.deepEqual(stored.map(s => s.id), strokes.map(s => s.id), 'Stroke count or stacking order changed');
  assert.deepEqual(stored.filter(s => s.id !== strokeId), strokes.filter(s => s.id !== strokeId));
  const { points, width, ...metadata } = stored.find(s => s.id === strokeId);
  const { points: oldPoints, width: oldWidth, ...oldMetadata } = original;
  assert.deepEqual(metadata, oldMetadata);
  assert.equal(points.length, oldPoints.length);
  const [left, top, right, bottom] = example.bounds;
  const box = await canvas.boundingBox();
  assert.ok(box, 'Canvas disappeared after commit');
  // A browser rounds mouse events to CSS pixels. Allow one CSS pixel in each paper axis.
  for (const [index, [x, y]] of [[left, top], [right, bottom]].entries()) {
    assert.ok(Math.abs(points[index].x - x) <= 1000 / box.width + 0.1, 'Unexpected horizontal resize');
    assert.ok(Math.abs(points[index].y - y) <= 600 / box.height + 0.1, 'Unexpected vertical resize');
  }
  assert.ok(Math.abs(width - oldWidth * example.factor) <= 0.11, 'Unexpected stored pen width');
}

// Use the Worker (or the Worker's local dev URL) for HTTP status. Vite's history
// fallback alone cannot establish whether an unknown production route returns 404.
export async function checkUpdatesRoutes(request, origin) {
  for (const [path, expected] of [['/updates', 200], ['/updates/', 404], ['/update', 404]]) {
    const response = await request.get(new URL(path, origin).href, { maxRedirects: 0 });
    try {
      assert.equal(response.status(), expected, path);
    } finally {
      await response.dispose();
    }
  }
}

export async function checkPadUpdatesHarness(browser) {
  const plan = padUpdatesPlan();
  const { width, height } = plan.desktop;
  const page = await browser.newPage({ viewport: { width, height } });
  try {
    await page.setContent('<canvas width="1000" height="600"></canvas>');
    const canvas = page.locator('canvas');
    await canvas.evaluate(el => {
      for (const event of ['pointerdown', 'pointerup']) {
        el.addEventListener(event, e => {
          el.dataset[event] = JSON.stringify([e.offsetX, e.offsetY]);
        });
      }
    });
    for (const example of plan.corners) {
      await dragFixtureCorner(page, canvas, example);
      const events = await canvas.evaluate(el => ({
        down: JSON.parse(el.dataset.pointerdown), up: JSON.parse(el.dataset.pointerup),
      }));
      const west = example.corner.endsWith('w');
      const north = example.corner.startsWith('n');
      const padX = west ? -8 : 8;
      const padY = north ? -8 : 8;
      assert.deepEqual(events.down, [(west ? 400 : 600) + padX, (north ? 240 : 360) + padY]);
      // Compute the endpoint independently of the expected bounds used by the mouse driver.
      assert.deepEqual(events.up, [
        events.down[0] + (west ? -200 : 200) * (example.factor - 1),
        events.down[1] + (north ? -120 : 120) * (example.factor - 1),
      ]);
    }
  } finally {
    await page.close();
  }
}

export async function checkPublicUpdates(browser, { uiOrigin, workerOrigin, notes, viewport }) {
  const context = await browser.newContext({ baseURL: uiOrigin, viewport });
  try {
    await checkUpdatesRoutes(context.request, workerOrigin);
    const page = await context.newPage();
    const errors = [];
    const apiCalls = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      const { pathname } = new URL(request.url());
      if (/^\/(?:api\/|auth\/v1(?:\/|$)|rest\/v1(?:\/|$))/.test(pathname)) apiCalls.push(pathname);
    });
    const response = await page.goto('/updates');
    assert.equal(response?.status(), 200);
    const title = page.getByRole('heading', { level: 1, name: '업데이트 내역', exact: true });
    await title.waitFor();
    const main = page.getByRole('main');
    assert.equal(await main.count(), 1);
    const cards = main.locator('ol > li').filter({ has: page.locator('time') });
    assert.equal(await cards.count(), notes.length, 'Expected one version card per release');
    for (const [index, note] of notes.entries()) {
      const card = cards.nth(index);
      await card.getByRole('heading', { name: note.title, exact: true }).waitFor();
      assert.equal(await card.locator('time').getAttribute('datetime'), note.date);
      await card.getByText('v' + note.version, { exact: true }).waitFor();
      await card.getByText(note.category, { exact: true }).waitFor();
      for (const change of note.changes) await card.getByText(change, { exact: true }).waitFor();
      if (note.note) await card.getByText(note.note, { exact: true }).waitFor();
    }
    await cards.first().getByText('최신 업데이트', { exact: true }).waitFor();
    assert.equal(await main.getByText('최신 업데이트', { exact: true }).count(), 1);
    assert.equal(await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - innerWidth)), 0);
    assert.deepEqual(apiCalls, [], 'Public updates page made an API or authentication request');
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}
