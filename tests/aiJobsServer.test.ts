import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TeacherAiJobs } from '../worker/ai/jobs.ts';
import { handleAiJobsRoute } from '../worker/routes/aiJobs.ts';
import type { WorkerEnv } from '../worker/env.ts';

const teacher = '00000000-0000-4000-8000-000000000001';
const colleague = '00000000-0000-4000-8000-000000000002';
const caseId = '11111111-0000-4000-8000-000000000001';
const otherCase = '11111111-0000-4000-8000-000000000002';
const fixtureUrl = 'http://127.0.0.1:8997/provider';
const meta = { tier: 1, provider: 'anthropic', model: 'synthetic' };
const ok = () => Response.json({ result: { problemSummary: '합성 문제', questions: [] }, meta });
const denied = () =>
  Response.json(
    {
      error: '개인 AI 키가 필요합니다.',
      code: 'PERSONAL_KEY_REQUIRED',
      tiersAttempted: ['operator_claude', 'operator_vertex'],
    },
    { status: 402 },
  );

function harness() {
  const owners = new Map([
    [caseId, teacher],
    [otherCase, colleague],
  ]);
  const users = new Set([teacher, colleague]);
  let provider: () => Promise<Response> | Response = ok;
  const calls: Record<string, unknown>[] = [];
  const env: WorkerEnv = {
    APP_ENV: 'local-stack',
    LOCAL_AI_FIXTURE_URL: fixtureUrl,
    SUPABASE_URL: 'https://synthetic.test',
    SUPABASE_SERVICE_ROLE_KEY: 'dummy-service',
    SUPABASE_ANON_KEY: 'dummy-anon',
    ASSETS: {} as Fetcher,
  };
  const objects = new Map<string, ReturnType<typeof makeObject>>();
  function makeObject() {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys=ON');
    let alarmAt: number | null = null;
    const state = {
      storage: {
        sql: {
          exec(query: string, ...bindings: Array<string | number | null>) {
            const rows = db.prepare(query).all(...bindings);
            return {
              toArray: () => rows,
              one: () => {
                if (rows.length !== 1) throw Error('expected one SQL row');
                return rows[0];
              },
            };
          },
        },
        transactionSync(fn: () => unknown) {
          db.exec('BEGIN');
          try {
            const result = fn();
            db.exec('COMMIT');
            return result;
          } catch (err) {
            db.exec('ROLLBACK');
            throw err;
          }
        },
        setAlarm: async (time: number) => {
          alarmAt = time;
        },
        deleteAlarm: async () => {
          alarmAt = null;
        },
      },
    } as unknown as DurableObjectState;
    return {
      db,
      state,
      room: new TeacherAiJobs(state, env),
      restart() {
        this.room = new TeacherAiJobs(state, env);
      },
      getAlarm: () => alarmAt,
    };
  }
  const get = (id: string) => {
    if (!objects.has(id)) objects.set(id, makeObject());
    return objects.get(id)!;
  };
  env.AI_JOBS = {
    idFromName: (name: string) => name,
    get: (id: string) => ({
      fetch: (input: string, init: RequestInit) => get(id).room.fetch(new Request(input, init)),
    }),
  } as unknown as DurableObjectNamespace;
  const profile = (id: string) => ({
    id,
    email: id + '@example.org',
    email_confirmed_at: 'today',
    app_metadata: { role: 'teacher' },
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | Request | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.href === fixtureUrl) {
        calls.push(JSON.parse(String(init?.body)));
        return provider();
      }
      if (url.pathname === '/auth/v1/user') {
        const id = new Headers(init?.headers).get('Authorization')?.slice(7) || '';
        return users.has(id) ? Response.json(profile(id)) : new Response(null, { status: 401 });
      }
      if (url.pathname.startsWith('/auth/v1/admin/users/')) {
        const id = url.pathname.split('/').at(-1)!;
        return users.has(id) ? Response.json(profile(id)) : new Response(null, { status: 404 });
      }
      if (url.pathname === '/rest/v1/reconstructed_items') return new Response(null, { status: 201 });
      if (url.pathname === '/rest/v1/cases') {
        const own = url.searchParams.get('teacher_id')?.slice(3);
        const ids = url.searchParams.get('id')?.slice(4, -1).split(',') || [];
        return Response.json(ids.filter((id) => owners.get(id) === own).map((id) => ({ id })));
      }
      throw Error('Unexpected request ' + url.pathname);
    }),
  );
  const send = (path: string, method = 'GET', body?: unknown, id = teacher) =>
    handleAiJobsRoute(
      new Request('https://app.example/api/ai/jobs' + path, {
        method,
        headers: { Authorization: 'Bearer ' + id },
        body: body ? JSON.stringify(body) : undefined,
      }),
      env,
      path.split('?')[0],
    );
  const request = (over: Record<string, unknown> = {}) => ({
    requestId: crypto.randomUUID(),
    caseId,
    stage: 'scan',
    kind: 'scan',
    sourceKey: 'source-a',
    input: { unitId: 'a', unitLabel: '수학', standardsText: '', problem: '2+2', prereqCatalog: '', bankReference: '' },
    ...over,
  });
  return {
    send,
    request,
    get,
    calls,
    owners,
    users,
    setProvider: (fn: typeof provider) => {
      provider = fn;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('durable teacher AI jobs', () => {
  it('persists acceptance, coalesces repeated submits, and restores the normalized result after object restart and sign-in', async () => {
    const h = harness();
    const data = h.request();
    const [a, b] = await Promise.all([
      h.send('', 'POST', data),
      h.send('', 'POST', { ...data, requestId: crypto.randomUUID() }),
    ]);
    expect([a.status, b.status]).toEqual([202, 202]);
    const { job } = await a.json();
    expect((await b.json()).job.id).toBe(job.id);
    const box = h.get(teacher);
    expect(box.getAlarm()).toBeTypeOf('number');
    expect(h.calls).toHaveLength(0);
    box.restart();
    await box.room.alarm();
    expect(h.calls).toHaveLength(1);
    const detail = await (await h.send('/' + job.id)).json();
    expect(detail).toMatchObject({
      job: { status: 'completed', read: false },
      result: { result: { problemSummary: '합성 문제' }, meta },
    });
    expect(
      box.db
        .prepare('SELECT DISTINCT name FROM parts')
        .all()
        .map((row) => row.name),
    ).toEqual(['result']);
    expect((await (await h.send('/' + job.id + '/applied', 'POST')).json()).job).toMatchObject({
      read: false,
      applied: true,
    });
    expect((await h.send('/' + job.id + '/read', 'POST')).status).toBe(200);
    expect((await (await h.send('/' + job.id + '/applied', 'POST')).json()).job).toMatchObject({
      read: true,
      applied: true,
    });
    expect((await (await h.send('', 'POST', data)).json()).job.status).toBe('completed');
    expect((await h.send('', 'POST', { ...data, sourceKey: 'another' })).status).toBe(409);
  });

  it('checks case ownership and approval, exposes nothing to other teachers, and expires retained results', async () => {
    const h = harness();
    expect((await h.send('', 'POST', h.request({ caseId: otherCase }))).status).toBe(404);
    expect((await h.send('', 'GET', undefined, 'expired')).status).toBe(401);
    const { job } = await (await h.send('', 'POST', h.request())).json();
    expect((await h.send('/' + job.id, 'GET', undefined, colleague)).status).toBe(404);
    expect((await (await h.send('', 'GET', undefined, colleague)).json()).jobs).toEqual([]);
    h.users.delete(teacher);
    await h.get(teacher).room.alarm();
    expect(h.calls).toHaveLength(0);
    h.users.add(teacher);
    expect((await (await h.send('/' + job.id)).json()).job).toMatchObject({ status: 'failed', error: { status: 403 } });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 7 * 86_400_000 + 1000);
    expect((await (await h.send('')).json()).jobs).toEqual([]);
    expect(h.get(teacher).db.prepare('SELECT count(*) AS n FROM requests').get()?.n).toBe(0);
  });

  it('preserves actionable key errors without storing raw images or personal credentials', async () => {
    const h = harness();
    const data = h.request();
    expect((await h.send('', 'POST', { ...data, input: { ...data.input, image: { base64: 'private' } } })).status).toBe(
      400,
    );
    const { job } = await (await h.send('', 'POST', data)).json();
    h.setProvider(denied);
    await h.get(teacher).room.alarm();
    expect((await (await h.send('/' + job.id)).json()).job).toMatchObject({
      status: 'failed',
      error: { status: 402, code: 'PERSONAL_KEY_REQUIRED', tiersAttempted: ['operator_claude', 'operator_vertex'] },
    });
    expect(h.get(teacher).db.prepare('SELECT count(*) AS n FROM parts').get()?.n).toBe(0);
    h.setProvider(ok);
    const retry = await (await h.send('', 'POST', { ...data, requestId: crypto.randomUUID() })).json();
    expect(retry.job.id).not.toBe(job.id);
    await h.get(teacher).room.alarm();
    expect((await (await h.send('/' + retry.job.id)).json()).job.status).toBe('completed');
  });

  it('coalesces overlapping alarms while accepting a second request and returns a failed key only once', async () => {
    const h = harness();
    const data = h.request();
    const { job } = await (await h.send('', 'POST', data)).json();
    const hold = Promise.withResolvers<Response>();
    const began = Promise.withResolvers<void>();
    h.setProvider(() => {
      began.resolve();
      return hold.promise;
    });
    const box = h.get(teacher);
    const first = box.room.alarm();
    await began.promise;
    const overlap = box.room.alarm();
    const next = await (await h.send('', 'POST', h.request({ sourceKey: 'next' }))).json();
    hold.resolve(ok());
    await Promise.all([overlap, first]);
    expect(h.calls).toHaveLength(1);
    expect((await (await h.send('/' + job.id)).json()).job.status).toBe('completed');
    h.setProvider(denied);
    await box.room.alarm();
    expect((await (await h.send('/' + next.job.id)).json()).job.error.code).toBe('PERSONAL_KEY_REQUIRED');
  });

  it.each([false, true])(
    'resumes a batch in another alarm without recharging the first slot (stop = %s)',
    async (stop) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const h = harness();
      const slots = ['numbers', 'same'].map((difficulty) => ({
        unitLabel: '수학',
        originalProblem: '2+2',
        count: 1,
        difficulty,
        existingSummaries: [],
      }));
      const { job } = await (
        await h.send('', 'POST', h.request({ stage: 'reflect', kind: 'batch', input: { slots } }))
      ).json();
      h.setProvider(() => {
        if (h.calls.length === 1) vi.setSystemTime(Date.now() + 7 * 60_000);
        return Response.json({ meta, result: { items: [{ title: '합성 문항', prompt: '2+2는?' }] } });
      });
      const box = h.get(teacher);
      await box.room.alarm();
      expect(h.calls).toHaveLength(1);
      expect((await (await h.send('/' + job.id)).json()).job.status).toBe('running');
      if (stop) expect((await h.send('/' + job.id + '/stop', 'POST')).status).toBe(200);
      box.restart();
      await box.room.alarm();
      const detail = await (await h.send('/' + job.id)).json();
      expect(detail.job.status).toBe('completed');
      expect(detail.result.slots.map((slot: { state: string }) => slot.state)).toEqual([
        'done',
        stop ? 'waiting' : 'done',
      ]);
      expect(h.calls).toHaveLength(stop ? 1 : 2);
      expect(
        box.db
          .prepare('SELECT DISTINCT name FROM parts')
          .all()
          .map((row) => row.name),
      ).toEqual(['result']);
    },
  );

  it('pages summaries with equal timestamps and rejects invalid cursors and mismatched stages', async () => {
    const h = harness();
    expect((await h.send('', 'POST', h.request({ stage: 'reflect' }))).status).toBe(400);
    const seed = h.get(teacher);
    const insert = seed.db.prepare(
      "INSERT INTO jobs (id,owner,caseId,stage,kind,targetId,sourceKey,signature,status,createdAt,completedAt) VALUES (?,?,?,'scan','scan','','a','a','completed',?,?)",
    );
    const now = Date.now();
    for (let i = 0; i < 103; i++) insert.run(crypto.randomUUID(), teacher, caseId, now, now);
    expect((await h.send('?cursor=invalid')).status).toBe(400);
    const first = await (await h.send('')).json();
    const second = await (await h.send('?cursor=' + first.nextCursor)).json();
    expect(first.jobs).toHaveLength(100);
    expect(second.jobs).toHaveLength(3);
    expect(second.nextCursor).toBeUndefined();
    expect(new Set([...first.jobs, ...second.jobs].map((job) => job.id)).size).toBe(103);
  });

  it('does not resurrect a case when an in-flight provider finishes after deletion', async () => {
    const h = harness();
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<Response>();
    h.setProvider(() => {
      entered.resolve();
      return finish.promise;
    });
    const { job } = await (await h.send('', 'POST', h.request())).json();
    const running = h.get(teacher).room.alarm();
    await entered.promise;
    h.owners.delete(caseId);
    expect((await h.send('/case/' + caseId, 'DELETE')).status).toBe(200);
    finish.resolve(ok());
    await running;
    expect((await h.send('/' + job.id)).status).toBe(404);
    expect(h.get(teacher).db.prepare('SELECT count(*) AS n FROM parts').get()?.n).toBe(0);
  });
});
