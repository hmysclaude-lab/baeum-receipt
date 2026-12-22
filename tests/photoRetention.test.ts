/**
 * META-44: 학생 풀이 사진은 약속한 기간이 지나면 지워져야 한다. 하룻밤에 몰려도, 전에 실패한 것이라도, 맥미니
 * 작업 대기열에 딸려 간 것이라도 그렇다. Supabase 는 가짜이고 목록 함수의 조건(5번 실패하면 뺀다)은 실제와 같다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { purgeExpiredPhotos } from '../worker/routes/photos.ts';
import { handleLocalWorkerRoute } from '../worker/routes/localWorker.ts';
import { tryLocalWorkerPipeline } from '../worker/ai/localQueue.ts';
import { testEnv } from './helpers/fakeRoom.ts';

const T = '11111111-1111-4111-8111-111111111111';
const uuid = (n: number) => `99999999-9999-4999-8999-${String(n).padStart(12, '0')}`;

interface Row {
  id: string;
  storage_path: string;
  purge_attempts: number;
  deleted_at?: string | null;
}
let photos: Row[];
let queue: Row[];
let files: Set<string>;
let requests: Array<{ method: string; path: string; body: unknown }>;
/** Paths the storage refuses to delete (403), paths it breaks on (500), and whether it is down altogether. */
let stuck: Set<string>;
let breaks: Set<string>;
let storageDown: boolean;
let patchDown: boolean;
let jobs: Array<Record<string, unknown> & { payload: Record<string, unknown> }>;

const photo = (n: number, over: Partial<Row> = {}): Row => {
  const row = { id: uuid(n), storage_path: `${T}/scratch/${uuid(n)}.jpg`, purge_attempts: 0, deleted_at: null, ...over };
  files.add(row.storage_path);
  return row;
};
const ids = (url: URL) => {
  const cond = url.searchParams.get('id') ?? '';
  return new Set(cond.startsWith('in.') ? cond.slice(4, -1).split(',') : [cond.replace(/^eq\./, '')]);
};
/** Storage answers a missing object with HTTP 400 and the real code in the body. */
const missing = () => Response.json({ statusCode: '404', error: 'not_found', message: 'Object not found' }, { status: 400 });

beforeEach(() => {
  photos = [];
  queue = [];
  files = new Set();
  requests = [];
  stuck = new Set();
  breaks = new Set();
  storageDown = false;
  patchDown = false;
  jobs = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    requests.push({ method, path: url.pathname, body });
    const gone = () => new Response(null, { status: 204 });
    if (url.pathname.startsWith('/storage/v1/object/student-work-photos')) {
      if (storageDown) return Response.json({ message: 'down' }, { status: 503 });
      const one = decodeURIComponent(url.pathname.slice('/storage/v1/object/student-work-photos'.length + 1));
      if (one) {
        if (stuck.has(one)) return Response.json({ message: 'refused' }, { status: 403 });
        if (breaks.has(one)) return Response.json({ message: 'internal' }, { status: 500 });
        return files.delete(one) ? Response.json({ message: 'Successfully deleted' }) : missing();
      }
      const paths = body!.prefixes as string[];
      if (paths.some((p) => stuck.has(p))) return Response.json({ message: 'refused' }, { status: 403 });
      if (paths.some((p) => breaks.has(p))) return Response.json({ message: 'internal' }, { status: 500 });
      return Response.json(paths.filter((p) => files.delete(p)).map((name) => ({ name })));
    }
    if (url.pathname === '/rest/v1/rpc/list_expired_case_photos') {
      const list = photos.filter((p) => !p.deleted_at && p.purge_attempts < 5).sort((a, b) => a.purge_attempts - b.purge_attempts);
      return Response.json(list.slice(0, body!.batch_limit as number));
    }
    if (url.pathname === '/rest/v1/case_photos') {
      if (method === 'GET') {
        const min = Number(url.searchParams.get('purge_attempts')?.replace('gte.', '') ?? 0);
        return Response.json(photos.filter((p) => !p.deleted_at && p.purge_attempts >= min).slice(0, Number(url.searchParams.get('limit'))));
      }
      if (patchDown) return Response.json({}, { status: 503 });
      const want = ids(url);
      for (const p of photos) if (want.has(p.id)) Object.assign(p, body);
      return gone();
    }
    if (url.pathname === '/rest/v1/photo_purge_queue') {
      const want = ids(url);
      if (method === 'GET') {
        const under = Number(url.searchParams.get('purge_attempts')?.replace('lt.', '') ?? Infinity);
        return Response.json(queue.filter((q) => q.purge_attempts < under).sort((a, b) => a.purge_attempts - b.purge_attempts).slice(0, Number(url.searchParams.get('limit'))));
      }
      if (method === 'PATCH') for (const q of queue) if (want.has(q.id)) Object.assign(q, body);
      if (method === 'DELETE') queue = queue.filter((q) => !want.has(q.id));
      return gone();
    }
    if (url.pathname === '/rest/v1/baeum_local_workers') return Response.json([{ worker_id: 'mac', paused_until: null }]);
    if (url.pathname === '/rest/v1/baeum_local_jobs') {
      if (method === 'POST') {
        jobs.push({ id: uuid(500), created_at: new Date().toISOString(), ...(body as { payload: Record<string, unknown> }) });
        return Response.json([jobs.at(-1)]);
      }
      const status = url.searchParams.get('status');
      const id = url.searchParams.get('id')?.replace('eq.', '');
      const either = url.searchParams.get('or');
      const before = /created_at\.lt\.([^,)]+)/.exec(either ?? '')?.[1];
      const ended = (s: unknown) => ['completed', 'failed', 'cancelled'].includes(String(s));
      const hit = jobs.filter((j) => {
        if (id && j.id !== id) return false;
        if (status?.startsWith('eq.') && j.status !== status.slice(3)) return false;
        if (status?.startsWith('in.') && !ended(j.status)) return false;
        if (url.searchParams.get('payload->>image') === 'not.is.null' && !j.payload.image) return false;
        return !before || ended(j.status) || String(j.created_at) < before;
      });
      if (method === 'PATCH') for (const j of hit) Object.assign(j, body);
      return Response.json(hit.map((j) => ({ ...j })));
    }
    return Response.json(0);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

const left = () => photos.filter((p) => !p.deleted_at).length;

describe('만료된 사진 정리 (META-44)', () => {
  it('한꺼번에 많이 만료돼도 그날 밤에 모두 지우고, 요청 수는 사진 수만큼 늘지 않는다', async () => {
    photos = Array.from({ length: 900 }, (_, i) => photo(i));
    const result = await purgeExpiredPhotos(testEnv);
    expect(left()).toBe(0);
    expect(files.size).toBe(0);
    expect(result.purged).toBe(900);
    expect(requests.length).toBeLessThanOrEqual(45);
  });

  it('지울 수 없는 사진 하나가 나머지를 막지 않고, 다음 날 밤에 다시 해 본다', async () => {
    photos = Array.from({ length: 120 }, (_, i) => photo(i));
    stuck.add(photos[3].storage_path);
    await purgeExpiredPhotos(testEnv);
    expect(left()).toBe(1);
    expect(photos[3]).toMatchObject({ deleted_at: null, purge_attempts: 1 }); // one night, one attempt
    for (let night = 0; night < 7; night += 1) await purgeExpiredPhotos(testEnv);
    expect(photos[3].purge_attempts).toBe(8);
    stuck.clear();
    await purgeExpiredPhotos(testEnv);
    expect(left()).toBe(0);
    expect(files.size).toBe(0);
  });

  it('저장소가 멈춘 밤에는 몇 장만 해 보고 그만두며, 다음 날 모두 지운다', async () => {
    photos = Array.from({ length: 300 }, (_, i) => photo(i));
    queue = [photo(900)];
    storageDown = true;
    await purgeExpiredPhotos(testEnv);
    expect(left()).toBe(300);
    expect(photos.filter((p) => p.purge_attempts > 0).length).toBeLessThanOrEqual(5);
    expect(requests.filter((r) => r.path.startsWith('/storage/')).length).toBeLessThanOrEqual(6);
    storageDown = false;
    await purgeExpiredPhotos(testEnv);
    expect(left()).toBe(0);
  });

  it('저장소가 한 파일에서만 500 을 내도 나머지는 그날 모두 지우고, 그 파일은 실패로 센다 (P4B-02)', async () => {
    photos = Array.from({ length: 300 }, (_, i) => photo(i));
    queue = [photo(900)];
    breaks.add(photos[3].storage_path);
    await purgeExpiredPhotos(testEnv);
    expect(left()).toBe(1);
    expect(photos[3]).toMatchObject({ deleted_at: null, purge_attempts: 1 });
    expect(queue).toEqual([]);
    await purgeExpiredPhotos(testEnv);
    expect(photos[3].purge_attempts).toBe(2);
    breaks.clear();
    await purgeExpiredPhotos(testEnv);
    expect(left()).toBe(0);
  });

  it('남은 사진이 그 파일 하나뿐이어도 실패로 세고, 밀린 파일 정리로 넘어간다 (P4B-02)', async () => {
    photos = [photo(1)];
    queue = [photo(900), photo(901)];
    breaks.add(photos[0].storage_path);
    await purgeExpiredPhotos(testEnv);
    expect(photos[0].purge_attempts).toBe(1);
    expect(queue).toEqual([]);
  });

  it('망가진 파일이 앞쪽에 여러 개 몰려 있어도 며칠 안에 나머지가 모두 지워진다 (P4B-02)', async () => {
    photos = Array.from({ length: 150 }, (_, i) => photo(i));
    for (const p of photos.slice(0, 12)) breaks.add(p.storage_path);
    for (let night = 0; night < 3; night += 1) await purgeExpiredPhotos(testEnv);
    expect(left()).toBe(12);
    expect(photos.slice(0, 12).every((p) => p.purge_attempts > 0)).toBe(true);
  });

  it('파일이 이미 없는 사진은 지운 것으로 적는다', async () => {
    photos = [photo(1), photo(2)];
    files.clear();
    stuck.add('nothing');
    await purgeExpiredPhotos(testEnv);
    expect(left()).toBe(0);
  });

  it('지웠다는 기록을 못 남기는 밤에도 끝없이 돌지 않는다', async () => {
    photos = Array.from({ length: 250 }, (_, i) => photo(i));
    patchDown = true;
    await purgeExpiredPhotos(testEnv);
    expect(requests.length).toBeLessThanOrEqual(20);
  });

  it('계정·사례 삭제로 밀린 파일도 하룻밤에 비운다', async () => {
    queue = Array.from({ length: 240 }, (_, i) => photo(i));
    queue[0].purge_attempts = 6;
    await purgeExpiredPhotos(testEnv);
    expect(queue).toEqual([]);
    expect(files.size).toBe(0);
  });
});

describe('맥미니 작업에 딸려 간 사진 (META-44)', () => {
  const env = { ...testEnv, BAEUM_LOCAL_WORKER_SECRET: 'x'.repeat(40), LOCAL_WORKER_CLAIM_TIMEOUT_MS: '1000' } as never;
  const payload = { originalProblem: 'p', image: { base64: 'PHOTO', mimeType: 'image/jpeg' } };
  const run = () => tryLocalWorkerPipeline(env, { teacherId: T, kind: 'reconstruct', personalKeyFirst: false, payload });
  const LEASE = uuid(7);
  const worker = (path: string, body: Record<string, unknown>) =>
    handleLocalWorkerRoute(
      new Request('https://w.test/x', { method: 'POST', headers: { 'X-Baeum-Local-Worker-Key': 'x'.repeat(40) }, body: JSON.stringify({ jobId: uuid(500), workerId: 'mac', leaseToken: LEASE, ...body }) }),
      env,
      path,
    );
  const claim = async () => {
    while (!jobs.length) await new Promise((r) => setTimeout(r, 5));
    Object.assign(jobs[0], { status: 'claimed', worker_id: 'mac', lease_token: LEASE, teacher_id: T, kind: 'reconstruct' });
  };

  it('아무도 맡지 않아 취소되면 사진을 비운다', async () => {
    expect(await run()).toMatchObject({ usedLocal: false, reason: 'claim_timeout' });
    expect(jobs[0]).toMatchObject({ status: 'cancelled', payload: { originalProblem: 'p', image: null } });
  });

  it('작업기가 끝내거나 실패하면 그 자리에서 비운다', async () => {
    for (const [path, body, status] of [['/finish', { result: { items: [] } }, 'completed'], ['/fail', { errorCode: 'x' }, 'failed']] as const) {
      jobs = [];
      const pending = run();
      await claim();
      expect((await worker(path, body)).status).toBe(200);
      expect(jobs[0]).toMatchObject({ status, payload: { originalProblem: 'p', image: null } });
      expect((await pending).usedLocal).toBe(status === 'completed');
    }
  });

  it('부른 쪽이 사라져 남은 사진은 밤 정리가 비우고, 방금 넣은 작업은 건드리지 않는다', async () => {
    const at = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
    jobs = [
      { id: 'a', status: 'failed', created_at: at(0.1), payload: { ...payload } },
      { id: 'b', status: 'claimed', created_at: at(3), payload: { ...payload } },
      { id: 'c', status: 'queued', created_at: at(0), payload: { ...payload } },
    ];
    await purgeExpiredPhotos(testEnv);
    expect(jobs.map((j) => Boolean(j.payload.image))).toEqual([false, false, true]);
  });
});
