/**
 * META-63: 로그아웃에 실패했는데 「로그아웃했습니다」라고 하면, 공용 PC 에서 다음 사람이 그 계정과 학생 기록을 연다.
 * 실제 인증 라이브러리와 앱 전체로, 끊긴 와이파이와 서버 오류에서 이 기기에 로그인이 남는지 본다.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountTeacherApp, type TeacherApp } from './helpers/teacherApp.tsx';

let app: TeacherApp;
afterEach(() => {
  app.unmount();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const signOut = async () => {
  await app.press(/계정|teacher@example/);
  await app.press(/^로그아웃$/);
  await app.until(() => app.toasts.some((t) => /로그아웃/.test(t)));
};

describe('로그아웃 (META-63)', { timeout: 20_000 }, () => {
  for (const [name, answer] of [
    ['와이파이가 끊겼을 때', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['인증 서버가 503 일 때', () => Response.json({ message: 'unavailable' }, { status: 503 })],
    ['정상일 때', () => undefined],
  ] as const) {
    it(`${name}: 이 기기의 로그인을 지운 뒤에만 로그아웃했다고 알린다`, async () => {
      app = await mountTeacherApp({ respond: ({ path }) => (path === '/auth/v1/logout' ? (answer() as never) : undefined) });
      expect(app.signedInOnThisDevice()).toBe(true);
      await signOut();
      expect(app.toasts.at(-1)).toMatch(/^로그아웃하고/);
      expect(app.signedInOnThisDevice()).toBe(false);
      expect(app.host.innerHTML).not.toMatch(/teacher@example\.com/);
    });
  }

  it('이 기기에서도 지우지 못하면 로그아웃했다고 하지 않는다', async () => {
    app = await mountTeacherApp({ respond: ({ path }) => (path === '/auth/v1/logout' ? (Promise.reject(new TypeError('x')) as never) : undefined) });
    vi.spyOn(globalThis.localStorage, 'removeItem').mockImplementation(() => {
      throw new Error('storage locked');
    });
    await signOut();
    expect(app.toasts.at(-1)).toBe('로그아웃하지 못했습니다. 이 기기에 로그인이 남아 있으니 잠시 후 다시 눌러 주세요.');
    expect(app.host.innerHTML).toMatch(/teacher@example\.com/);
  });
});
