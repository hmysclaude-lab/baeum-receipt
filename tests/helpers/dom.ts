import { parseHTML } from 'linkedom';

/**
 * A small browser for component tests (linkedom, already in the lockfile): layout is a fixed 1000 × 600 box and
 * canvas drawing does nothing. Import it before the component under test.
 */

const { window: win, document: doc } = parseHTML('<!doctype html><html><head></head><body></body></html>') as unknown as {
  window: Record<string, any>;
  document: Document;
};

const g = globalThis as Record<string, any>;
const define = (target: Record<string, any>, key: string, value: unknown) =>
  Object.defineProperty(target, key, { value, configurable: true, writable: true });

const kept = new Map<string, string>();
const storage = {
  getItem: (k: string) => kept.get(k) ?? null,
  setItem: (k: string, v: string) => void kept.set(k, String(v)),
  removeItem: (k: string) => void kept.delete(k),
  clear: () => kept.clear(),
};

// linkedom has no doctype handling; KaTeX warns about quirks mode without this.
define(doc as unknown as Record<string, any>, 'compatMode', 'CSS1Compat');
define(g, 'window', win);
define(g, 'document', doc);
define(g, 'navigator', { userAgent: 'node', platform: '', maxTouchPoints: 0 });
for (const k of ['HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'SVGElement', 'Text', 'DocumentFragment', 'HTMLCanvasElement']) {
  if (win[k]) define(g, k, win[k]);
}
define(g, 'HTMLIFrameElement', win.HTMLIFrameElement ?? class {});
for (const target of [g, win]) {
  define(target, 'localStorage', storage);
  define(target, 'sessionStorage', storage);
  define(target, 'matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  define(target, 'requestAnimationFrame', (f: (t: number) => void) => setTimeout(() => f(performance.now()), 0));
  define(target, 'cancelAnimationFrame', (id: number) => clearTimeout(id));
  define(target, 'getComputedStyle', () => ({ fontFamily: 'sans-serif', overflowY: 'visible', getPropertyValue: () => '' }));
}
define(g, 'CSS', { supports: () => false, escape: (s: string) => s });
define(win, 'innerWidth', 1000);
define(win, 'innerHeight', 800);
define(win, 'scrollTo', () => {});
define(win, 'getSelection', () => null);
define(win, 'location', { href: 'https://re.atimath.app/ABC234', origin: 'https://re.atimath.app', pathname: '/ABC234', search: '', hash: '', reload() {}, assign() {} });

const proto = win.HTMLElement.prototype as Record<string, any>;
const box = { left: 0, top: 0, right: 1000, bottom: 600, width: 1000, height: 600, x: 0, y: 0 };
define(proto, 'getBoundingClientRect', () => box);
define(proto, 'getClientRects', () => [box]);
for (const k of ['setPointerCapture', 'releasePointerCapture', 'focus', 'scrollIntoView', 'scrollTo']) define(proto, k, () => {});
define(proto, 'hasPointerCapture', () => false);
// <dialog>: open or closed is all a test needs.
define(proto, 'showModal', function (this: Element) {
  this.setAttribute('open', '');
});
define(proto, 'close', function (this: Element) {
  this.removeAttribute('open');
});
Object.defineProperty(proto, 'clientWidth', { get: () => 1000, configurable: true });
Object.defineProperty(proto, 'clientHeight', { get: () => 600, configurable: true });

const ctx = new Proxy({} as Record<string | symbol, unknown>, {
  get: (t, k) => (k in t ? t[k] : k === 'measureText' ? (s: string) => ({ width: s.length * 10 }) : () => undefined),
  set: (t, k, v) => {
    t[k] = v;
    return true;
  },
});
for (let p = Object.getPrototypeOf(doc.createElement('canvas')); p; p = Object.getPrototypeOf(p)) {
  if (Object.prototype.hasOwnProperty.call(p, 'getContext')) define(p, 'getContext', () => ctx);
}
define(proto, 'getContext', () => ctx);

export const window = win;
export const document = doc;
export const tick = (ms = 5) => new Promise<void>((r) => setTimeout(r, ms));

/** Dispatches one pointer event on an element. */
export function pointer(el: Element, type: string, p: Record<string, unknown>): void {
  const e = new win.Event(type, { bubbles: true, cancelable: true });
  Object.assign(e, { pointerId: 1, pointerType: 'pen', button: 0, buttons: 1, clientX: 0, clientY: 0, shiftKey: false, ...p });
  el.dispatchEvent(e as Event);
}

export function click(el: Element): void {
  el.dispatchEvent(new win.Event('click', { bubbles: true, cancelable: true }) as Event);
}
