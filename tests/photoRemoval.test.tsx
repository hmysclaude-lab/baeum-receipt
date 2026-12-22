/**
 * META-37: 학생 풀이 사진을 지웠다고 알렸으면 서버에서도 지워져 있어야 한다. 앱 전체를 띄우고 실제 단추를 눌러,
 * 삭제가 실패할 때, 올리는 중에 지울 때, 올리는 중에 다음 학생을 열 때를 본다. 자르기 창만 가짜다.
 */
import { document } from './helpers/dom.ts';
import { flushSync } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountTeacherApp, TEACHER, type TeacherApp } from './helpers/teacherApp.tsx';

vi.mock('../src/components/ImageCropModal.tsx', () => ({
  readFileAsDataUrl: async () => 'data:image/jpeg;base64,AAAA',
  ImageCropModal: ({ src, onConfirm }: { src: string | null; onConfirm: (r: unknown) => void }) =>
    src ? (
      <button type="button" onClick={() => onConfirm({ url: src, base64: 'AAAA', mimeType: 'image/jpeg', originalUrl: src })}>
        자르기 확인
      </button>
    ) : null,
}));

const CASE = '33333333-3333-4333-8333-333333333333';
const NEXT = '44444444-4444-4444-8444-444444444444';
const photoNo = (n: number) => `99999999-9999-4999-8999-${String(n).padStart(12, '0')}`;
const row = (id: string, title: string) => ({
  id, teacher_id: TEACHER, title, student_label: '3번', school_level: 'middle', unit_id: 'm1_int', current_stage: 'scan', evidence_version: 1,
  standard_ids: [], type_refs: [], stale_stages: [], source_confirmed: false,
  scan_state: { problem: '1+1', photoId: null, result: null, selectedIds: [], marks: {}, customQuestions: [], basicMode: false },
  express_state: { problem: '', memo: '', photoId: null, result: null, ocrConfirmed: false },
  feedback_state: { result: null }, reflect_state: { items: [] }, case_followups: [], archived: false,
  created_at: '2026-12-20T00:00:00Z', updated_at: '2026-12-20T00:00:00Z',
});

let app: TeacherApp;
/** 서버에 있는 사진 번호. */
let kept: Set<string>;
let uploads: number;
let holdUpload: Promise<void> | null;
let deleteFails: boolean;
beforeEach(() => {
  kept = new Set();
  uploads = 0;
  holdUpload = null;
  deleteFails = false;
});
afterEach(() => {
  app.unmount();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function start() {
  app = await mountTeacherApp({
    cases: [row(CASE, '첫 학생'), row(NEXT, '다음 학생')],
    respond: async ({ method, path }) => {
      if (path === '/api/photos' && method === 'POST') {
        const id = photoNo((uploads += 1));
        await holdUpload;
        kept.add(id);
        return Response.json({ id, expiresAt: '2027-01-05T00:00:00Z' });
      }
      if (path.startsWith('/api/photos/')) {
        const id = path.split('/').pop()!;
        if (method === 'DELETE') {
          if (deleteFails) return Response.json({ error: '사진 파일 삭제에 실패했습니다. 잠시 후 다시 시도해 주세요.' }, { status: 502 });
          return kept.delete(id) ? Response.json({ ok: true }) : Response.json({ error: '사진을 찾을 수 없습니다.' }, { status: 404 });
        }
        return kept.has(id) ? new Response(new Uint8Array([255, 216, 255]), { headers: { 'Content-Type': 'image/jpeg' } }) : new Response('{}', { status: 404 });
      }
      return undefined as never;
    },
  });
  await openCase('첫 학생');
}
async function openCase(title: string) {
  await app.press(/^기록/);
  await app.until(() => (app.host.textContent ?? '').includes(title));
  const card = [...app.host.querySelectorAll('button')].filter((b) => /이어서|열기|S ·|출발점/.test(b.textContent ?? ''));
  const own = card.find((b) => {
    for (let p = b.parentElement; p && p !== app.host; p = p.parentElement) {
      const text = p.textContent ?? '';
      if (text.includes('첫 학생') && text.includes('다음 학생')) return false;
      if (text.includes(title)) return true;
    }
    return false;
  });
  if (!own) throw new Error(`no way into ${title}`);
  flushSync(() => own.dispatchEvent(new Event('click', { bubbles: true, cancelable: true })));
  await app.until(() => app.host.querySelector('input[type=file]') !== null);
}
async function takePhoto() {
  const input = [...app.host.querySelectorAll('input')].find((i) => i.getAttribute('type') === 'file')! as HTMLInputElement;
  Object.defineProperty(input, 'files', { value: [{ name: 'a.jpg', type: 'image/jpeg' }], configurable: true });
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await app.until(() => /자르기 확인/.test(document.body.textContent ?? ''));
  await app.press(/자르기 확인/);
}
const scanPhotoOf = (id: string) => (app.cases.find((r) => r.id === id)?.scan_state as { photoId?: string | null } | undefined)?.photoId ?? null;
const settle = () => app.until(() => false, 900); // longer than the autosave delay

describe('학생 사진 지우기 (META-37)', { timeout: 30_000 }, () => {
  it('서버에서 지워지지 않으면 지웠다고 하지 않고, 다시 지울 수 있게 남긴다', async () => {
    await start();
    await takePhoto();
    await app.until(() => scanPhotoOf(CASE) !== null);
    deleteFails = true;
    await app.press(/^삭제$/);
    await app.until(() => app.toasts.some((t) => t.includes('사진')) && !app.toasts.at(-1)!.includes('적용'));
    await settle();
    expect(app.toasts).not.toContain('사진을 삭제했습니다.');
    expect(app.toasts.at(-1)).toBe('사진을 서버에서 지우지 못했습니다. 잠시 후 다시 삭제해 주세요.');
    expect(scanPhotoOf(CASE)).toBe(photoNo(1));

    deleteFails = false;
    await app.press(/^삭제$/);
    await app.until(() => app.toasts.at(-1) === '사진을 삭제했습니다.');
    await settle();
    expect(app.toasts.at(-1)).toBe('사진을 삭제했습니다.');
    expect([...kept]).toEqual([]);
    expect(scanPhotoOf(CASE)).toBeNull();
  });

  it('올리는 중에 지우면, 올리기가 끝난 사진도 서버에서 지우고 되살리지 않는다', async () => {
    await start();
    let release = () => {};
    holdUpload = new Promise((r) => (release = r));
    await takePhoto();
    await app.until(() => uploads === 1);
    await app.press(/^삭제$/);
    await app.until(() => false, 100);
    expect(app.toasts).not.toContain('사진을 삭제했습니다.');
    release();
    await app.until(() => app.toasts.at(-1) === '사진을 삭제했습니다.');
    await settle();
    expect(app.toasts.at(-1)).toBe('사진을 삭제했습니다.');
    expect([...kept]).toEqual([]);
    expect(scanPhotoOf(CASE)).toBeNull();
  });

  it('올리는 중에 지우고 바로 다른 사진을 올리면 새 사진만 남는다', async () => {
    await start();
    let release = () => {};
    holdUpload = new Promise((r) => (release = r));
    await takePhoto();
    await app.until(() => uploads === 1);
    await app.press(/^삭제$/);
    holdUpload = null;
    await takePhoto();
    await app.until(() => scanPhotoOf(CASE) === photoNo(2));
    release();
    await app.until(() => app.toasts.at(-1) === '사진을 삭제했습니다.');
    await settle();
    expect(scanPhotoOf(CASE)).toBe(photoNo(2));
    expect([...kept]).toEqual([photoNo(2)]);
    expect(app.host.querySelector('img[src^="data:image/jpeg"]')).not.toBeNull();
  });

  it('올리는 중에 지웠는데 서버가 지우지 못하면, 사례에 붙여 다시 지울 수 있게 한다', async () => {
    await start();
    let release = () => {};
    holdUpload = new Promise((r) => (release = r));
    await takePhoto();
    await app.until(() => uploads === 1);
    deleteFails = true;
    await app.press(/^삭제$/);
    release();
    await app.until(() => app.toasts.at(-1)?.startsWith('사진을 서버에서 지우지 못했습니다') === true);
    await settle();
    expect(app.toasts).not.toContain('사진을 삭제했습니다.');
    expect(scanPhotoOf(CASE)).toBe(photoNo(1));
  });

  it('바꾸던 사진과 붙어 있던 사진을 둘 다 못 지우면 붙어 있던 것을 남기고, 다시 누르면 둘 다 지운다 (P4B-10)', async () => {
    await start();
    await takePhoto();
    await app.until(() => scanPhotoOf(CASE) === photoNo(1));
    let release = () => {};
    holdUpload = new Promise((r) => (release = r));
    await takePhoto();
    await app.until(() => uploads === 2);
    deleteFails = true;
    await app.press(/^삭제$/);
    release();
    await app.until(() => app.toasts.at(-1)?.startsWith('사진을 서버에서 지우지 못했습니다') === true);
    await settle();
    expect(scanPhotoOf(CASE)).toBe(photoNo(1));
    expect([...kept].sort()).toEqual([photoNo(1), photoNo(2)]);

    deleteFails = false;
    await app.until(() => [...app.host.querySelectorAll('button')].some((b) => /^삭제$/.test(b.textContent ?? '')));
    await app.press(/^삭제$/);
    await app.until(() => app.toasts.at(-1) === '사진을 삭제했습니다.');
    await settle();
    expect([...kept]).toEqual([]);
    expect(scanPhotoOf(CASE)).toBeNull();
  });

  it('올리는 중에 다음 학생을 열어도 사진은 첫 학생 사례에 붙는다', async () => {
    await start();
    let release = () => {};
    holdUpload = new Promise((r) => (release = r));
    await takePhoto();
    await app.until(() => uploads === 1);
    await openCase('다음 학생');
    release();
    await app.until(() => scanPhotoOf(CASE) !== null);
    await settle();
    expect(scanPhotoOf(CASE)).toBe(photoNo(1));
    expect(scanPhotoOf(NEXT)).toBeNull();
  });

  it('올리는 중에 다른 사진으로 바꾸면 나중에 고른 사진이 남고, 앞의 것은 서버에서 지운다', async () => {
    await start();
    let releaseFirst = () => {};
    holdUpload = new Promise((r) => (releaseFirst = r));
    await takePhoto();
    await app.until(() => uploads === 1);
    holdUpload = null;
    await takePhoto();
    await app.until(() => scanPhotoOf(CASE) === photoNo(2));
    releaseFirst();
    await app.until(() => !kept.has(photoNo(1)) && kept.size === 1);
    await settle();
    expect(scanPhotoOf(CASE)).toBe(photoNo(2));
    expect([...kept]).toEqual([photoNo(2)]);
  });
});
