/**
 * META-65: 손바닥이 펜보다 먼저 닿아도 펜으로 쓴 획이 남아야 한다. 두 손가락 확대와 손가락 이동은 그대로다.
 * 브라우저가 보내는 포인터 이벤트를 흉내 낸 것이고, 실제 태블릿의 손바닥 무시 기능은 여기에 없다.
 */
import { document, pointer, tick, window } from './helpers/dom.ts';
import { afterEach, describe, expect, it } from 'vitest';
import { useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { VariantScratchpadCanvas } from '../src/components/hsteps/VariantScratchpadCanvas.tsx';
import { claimGesture } from '../src/lib/scratchpad/gestureOwner.ts';
import type { VariantStroke } from '../src/types/domain.ts';

let root: Root | null = null;
let host: HTMLElement;
let strokes: VariantStroke[] = [];
afterEach(() => {
  flushSync(() => root?.unmount());
  host.remove();
  window.localStorage.clear();
});

async function pad(penOnly?: boolean): Promise<Element> {
  strokes = [];
  function Pad() {
    const [s, set] = useState<VariantStroke[]>([]);
    return (
      <VariantScratchpadCanvas
        liveMode
        penOnly={penOnly}
        height={600}
        strokes={s}
        onChange={(next) => {
          strokes = next;
          set(next);
        }}
      />
    );
  }
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  flushSync(() => root!.render(<Pad />));
  await tick();
  return host.querySelector('canvas')!;
}
const PALM = 9;
const finger = (c: Element, type: string, id: number, x: number, y: number) => pointer(c, type, { pointerId: id, pointerType: 'touch', clientX: x, clientY: y });
async function penStroke(c: Element, x: number, id = 1) {
  const at = (type: string, i: number) => pointer(c, type, { pointerId: id, pointerType: 'pen', clientX: x + i * 5, clientY: 200 + i * 3 });
  at('pointerdown', 0);
  for (let i = 1; i < 10; i += 1) at('pointermove', i);
  at('pointerup', 9);
  await tick();
}
async function zoomIn(c: Element) {
  const e = new window.Event('wheel', { bubbles: true, cancelable: true });
  Object.assign(e, { ctrlKey: true, deltaY: -200, deltaX: 0, clientX: 500, clientY: 300 });
  c.dispatchEvent(e as Event);
  await tick();
}
const zoomText = () => host.querySelector('[aria-label="확대/축소 초기화"]')?.textContent ?? '';

describe('손바닥이 먼저 닿았을 때 (META-65)', () => {
  it('확대한 채 손을 얹고 써도 펜 획이 모두 남고, 화면은 움직이지 않는다', async () => {
    const c = await pad(true);
    await zoomIn(c);
    finger(c, 'pointerdown', PALM, 800, 500);
    await tick();
    await penStroke(c, 300);
    finger(c, 'pointermove', PALM, 820, 480);
    await penStroke(c, 400);
    finger(c, 'pointerup', PALM, 820, 480);
    await tick();
    expect(strokes.map((s) => s.points.length)).toEqual([10, 10]);
    // The second stroke lies 100 px to the right of the first: the palm did not pan the paper in between.
    const [a, b] = strokes.map((s) => s.points[0]);
    expect(b.y).toBe(a.y);
  });

  it('펜 전용이 정해지기 전 첫 사용에서도 남고, 손바닥 자국은 남지 않는다', async () => {
    const c = await pad();
    finger(c, 'pointerdown', PALM, 800, 500);
    finger(c, 'pointermove', PALM, 805, 505);
    await penStroke(c, 300);
    finger(c, 'pointerup', PALM, 805, 505);
    await tick();
    expect(strokes).toHaveLength(1);
    expect(strokes[0].points[0].x).toBe(300);
  });

  it('손이 두 군데 닿아 확대로 보였어도 펜이 닿으면 펜이 쓴다', async () => {
    const c = await pad(true);
    finger(c, 'pointerdown', PALM, 800, 500);
    finger(c, 'pointerdown', PALM + 1, 860, 540);
    await penStroke(c, 300);
    expect(strokes).toHaveLength(1);
    const zoom = zoomText();
    finger(c, 'pointermove', PALM + 1, 990, 590);
    await tick();
    expect(zoomText()).toBe(zoom);
  });

  it('펜으로 쓰는 중에 손가락이 닿아도 쓰던 획이 이어진다', async () => {
    const c = await pad(true);
    await zoomIn(c);
    pointer(c, 'pointerdown', { pointerId: 1, clientX: 300, clientY: 200 });
    finger(c, 'pointerdown', PALM, 800, 500);
    finger(c, 'pointerdown', PALM + 1, 860, 540);
    for (let i = 1; i < 10; i += 1) pointer(c, 'pointermove', { pointerId: 1, clientX: 300 + i * 5, clientY: 200 });
    pointer(c, 'pointerup', { pointerId: 1, clientX: 345, clientY: 200 });
    await tick();
    expect(strokes.map((s) => s.points.length)).toEqual([10]);
  });
});

describe('손짓의 주인 (META-65)', () => {
  it('펜만 손가락의 손짓을 넘겨받고, 그 밖에는 하던 손짓이 이어진다', () => {
    for (const kind of ['pen', 'touch', 'mouse']) expect(claimGesture(kind, null)).toBe('begin');
    expect(claimGesture('pen', 'fingers')).toBe('take-over');
    for (const [incoming, running] of [['pen', 'pen'], ['pen', 'mouse'], ['touch', 'pen'], ['touch', 'fingers'], ['mouse', 'fingers'], ['mouse', 'pen']] as const) {
      expect(claimGesture(incoming, running)).toBe('ignore');
    }
  });
});

describe('손가락 손짓은 그대로다 (META-65)', () => {
  it('두 손가락으로 벌리면 확대되고 획은 생기지 않는다', async () => {
    const c = await pad(true);
    const before = zoomText();
    finger(c, 'pointerdown', 1, 400, 300);
    finger(c, 'pointerdown', 2, 500, 300);
    finger(c, 'pointermove', 1, 300, 300);
    finger(c, 'pointermove', 2, 600, 300);
    finger(c, 'pointerup', 1, 300, 300);
    finger(c, 'pointerup', 2, 600, 300);
    await tick();
    expect(zoomText()).not.toBe(before);
    expect(strokes).toEqual([]);
  });

  it('펜 전용이 아니면 손가락으로도 쓴다', async () => {
    const c = await pad(false);
    finger(c, 'pointerdown', 1, 300, 200);
    for (let i = 1; i < 10; i += 1) finger(c, 'pointermove', 1, 300 + i * 5, 200);
    finger(c, 'pointerup', 1, 345, 200);
    await tick();
    expect(strokes.map((s) => s.points.length)).toEqual([10]);
  });

  it('펜을 뗀 뒤 손가락으로 다시 옮길 수 있다', async () => {
    const c = await pad(true);
    await zoomIn(c);
    finger(c, 'pointerdown', PALM, 800, 500);
    await penStroke(c, 300);
    finger(c, 'pointerup', PALM, 800, 500);
    finger(c, 'pointerdown', 3, 500, 300);
    finger(c, 'pointermove', 3, 450, 260);
    finger(c, 'pointerup', 3, 450, 260);
    await tick();
    await penStroke(c, 300);
    expect(strokes).toHaveLength(2);
    // Same place on the glass, another place on the paper: the finger moved it.
    expect(strokes[1].points[0].x).toBeGreaterThan(strokes[0].points[0].x);
  });
});
