import {
  AI_JOB_KINDS,
  type AiJobError,
  type AiJobKind,
  type AiJobRequest,
  type AiJobSummary,
} from '../../src/lib/aiJobsTypes.ts';
import {
  AiJobYield,
  ApiHttpError,
  executeAiJob,
  reconstructedItemRows,
  type AiJobInputs,
  type AiTransport,
} from '../../src/lib/aiJobExecute.ts';
import { bytesToBase64 } from '../../src/lib/voice/pcm.ts';
import { classifyAccess, sbAdminFetch, type SupabaseUserRecord } from '../auth.ts';
import type { WorkerEnv } from '../env.ts';
import { jsonResponse } from '../securityHeaders.ts';
import { processAiOperation } from '../routes/ai.ts';
import { readOwnedPhoto } from '../routes/photos.ts';
import type { ReconstructedItem } from '../../src/types/domain.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WEEK = 7 * 86_400_000;
const MAX_ACTIVE = 12;
const ALARM_BUDGET = 6 * 60_000;
const jobStages: Record<AiJobKind, readonly string[]> = {
  scan: ['scan'],
  express: ['express'],
  feedback: ['feedback'],
  'simpler-question': ['scan', 'express'],
  reconstruct: ['reflect'],
  batch: ['reflect'],
  'revise-item': ['reflect'],
  'redraw-figure': ['reflect'],
};
const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
type Row = Record<string, SqlStorageValue>;
type ProviderReply = { status: number; data: Record<string, unknown> };

const allowedFields: Record<Exclude<AiJobKind, 'batch'>, string> = {
  scan: 'unitLabel unitId standardsText problem prereqCatalog bankReference image',
  express: 'unitLabel unitId standardsText problem memo fixedTranscript scanSummary prereqCatalog image',
  feedback:
    'unitLabel problem transcript diagnosis errorType remedy studentAnswer correctAnswer memo scanMarksSummary supportSummary',
  'simpler-question': 'unitLabel originalQuestion studentResponse prereqCatalog depth parentQuestionId',
  reconstruct:
    'caseId unitId standardIds unitLabel originalProblem diagnosis correctAnswer difficulty responseKind count existingSummaries image originalFigure originalFigureText includePoints teacherRequest',
  'redraw-figure': 'caseId unitLabel item originalFigure teacherRequest failed errors drawMode',
  'revise-item': 'caseId unitLabel item teacherRequest originalProblem originalFigure originalFigureText',
};

function cleanInput(kind: AiJobKind, input: unknown): Record<string, unknown> {
  if (!isRecord(input)) throw new ApiHttpError('AI 작업 입력이 올바르지 않습니다.', 400);
  if (kind === 'batch') {
    if (!Array.isArray(input.slots) || !input.slots.length || input.slots.length > 4)
      throw new ApiHttpError('묶음 요청은 1~4개까지 가능합니다.', 400);
    return { slots: input.slots.map((slot) => cleanInput('reconstruct', slot)) };
  }
  const selected: Record<string, unknown> = {};
  for (const key of allowedFields[kind].split(' ')) {
    if (input[key] !== undefined) selected[key] = input[key];
  }
  if (selected.image != null) {
    if (!isRecord(selected.image) || typeof selected.image.photoId !== 'string' || !UUID.test(selected.image.photoId)) {
      throw new ApiHttpError('사진 저장이 끝난 뒤 다시 요청해 주세요.', 400);
    }
    selected.image = { photoId: selected.image.photoId };
  }
  if (isRecord(selected.item)) {
    const item = { ...selected.item };
    delete item.attempt;
    delete item.practicePad;
    if (isRecord(item.illustration)) {
      const ill = { ...item.illustration };
      delete ill.dataUrl;
      item.illustration = ill;
    }
    selected.item = item;
  } else if (kind === 'redraw-figure' || kind === 'revise-item') {
    throw new ApiHttpError('대상 문항을 확인해 주세요.', 400);
  }
  const json = JSON.stringify(selected);
  if (/"(?:base64|accessToken|refreshToken|apiKey|authorization|audio|dataUrl)"\s*:/i.test(json)) {
    throw new ApiHttpError('AI 작업 입력에 저장할 수 없는 데이터가 있습니다.', 400);
  }
  return selected;
}

function parseRequest(value: unknown): AiJobRequest {
  if (
    !isRecord(value) ||
    typeof value.requestId !== 'string' ||
    !UUID.test(value.requestId) ||
    typeof value.caseId !== 'string' ||
    !UUID.test(value.caseId) ||
    !AI_JOB_KINDS.includes(value.kind as AiJobKind) ||
    !jobStages[value.kind as AiJobKind].includes(String(value.stage)) ||
    typeof value.sourceKey !== 'string' ||
    !value.sourceKey ||
    value.sourceKey.length > 256 ||
    (value.targetId != null && (typeof value.targetId !== 'string' || value.targetId.length > 180))
  ) {
    throw new ApiHttpError('사례와 요청 정보를 확인해 주세요.', 400);
  }
  const kind = value.kind as AiJobKind;
  if (['simpler-question', 'redraw-figure', 'revise-item'].includes(kind) && !value.targetId) {
    throw new ApiHttpError('작업할 문항을 선택해 주세요.', 400);
  }
  return {
    requestId: value.requestId,
    caseId: value.caseId,
    stage: value.stage as AiJobRequest['stage'],
    kind,
    sourceKey: value.sourceKey,
    ...(typeof value.targetId === 'string' && value.targetId ? { targetId: value.targetId } : {}),
    input: cleanInput(kind, value.input),
  };
}

function summary(row: Row): AiJobSummary {
  return {
    id: String(row.id),
    caseId: String(row.caseId),
    stage: row.stage as AiJobSummary['stage'],
    kind: row.kind as AiJobKind,
    sourceKey: String(row.sourceKey),
    ...(row.targetId ? { targetId: String(row.targetId) } : {}),
    status: row.status as AiJobSummary['status'],
    createdAt: Number(row.createdAt),
    ...(row.completedAt ? { completedAt: Number(row.completedAt) } : {}),
    read: Boolean(row.isRead),
    applied: Boolean(row.applied),
    ...(row.stopRequested ? { stopRequested: true } : {}),
    ...(row.error ? { error: JSON.parse(String(row.error)) as AiJobError } : {}),
  };
}

async function digest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, '0')).join('');
}

function sortedJson(input: unknown): string {
  return JSON.stringify(input, (_, v: unknown) =>
    isRecord(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}

class JobFailure extends ApiHttpError {
  constructor(
    message: string,
    status: number,
    readonly code?: string,
    readonly tiersAttempted?: string[],
  ) {
    super(message, status);
  }
}

async function ownedCaseIds(env: WorkerEnv, owner: string, ids: string[]): Promise<Set<string>> {
  const visible = new Set<string>();
  for (let start = 0; start < ids.length; start += 50) {
    const chunk = ids.slice(start, start + 50);
    const response = await sbAdminFetch(
      env,
      `/rest/v1/cases?teacher_id=eq.${encodeURIComponent(owner)}&id=in.(${chunk.join(',')})&select=id`,
    );
    if (!response.ok) throw new JobFailure('사례를 확인하지 못했습니다. 잠시 뒤 다시 시도해 주세요.', 503);
    const rows: unknown = await response.json();
    if (!Array.isArray(rows)) throw new JobFailure('사례 목록을 확인하지 못했습니다.', 503);
    for (const row of rows) if (isRecord(row) && typeof row.id === 'string') visible.add(row.id);
  }
  return visible;
}

/** Each teacher has exactly one private object. SQL holds small summaries separately from sizeable results. */
export class TeacherAiJobs {
  private readonly sql: SqlStorage;
  private draining?: Promise<void>;

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: WorkerEnv,
  ) {
    this.sql = state.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, caseId TEXT NOT NULL, stage TEXT NOT NULL, kind TEXT NOT NULL,
      targetId TEXT NOT NULL, sourceKey TEXT NOT NULL, signature TEXT NOT NULL,
      status TEXT NOT NULL, createdAt INTEGER NOT NULL, completedAt INTEGER, error TEXT,
      isRead INTEGER NOT NULL DEFAULT 0, applied INTEGER NOT NULL DEFAULT 0, stopRequested INTEGER NOT NULL DEFAULT 0, batchStarted INTEGER NOT NULL DEFAULT -1)`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS jobs_active ON jobs(status,signature)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS jobs_time ON jobs(createdAt DESC,id DESC)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS jobs_expiry ON jobs(completedAt)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS jobs_case ON jobs(caseId)');
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, jobId TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE)',
    );
    this.sql.exec(`CREATE TABLE IF NOT EXISTS parts (jobId TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      name TEXT NOT NULL, part INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY(jobId,name,part))`);
  }

  private row(id: string): Row | undefined {
    return this.sql.exec('SELECT * FROM jobs WHERE id=?', id).toArray()[0];
  }

  // Keep each bound string well below SQLite row limits, including text from multi-item figure generation.
  private writePart(id: string, name: string, value: unknown): void {
    const text = JSON.stringify(value);
    this.sql.exec('DELETE FROM parts WHERE jobId=? AND name=?', id, name);
    // Preserve UTF-16 surrogate pairs at chunk boundaries.
    for (let offset = 0, index = 0; offset < text.length; index++) {
      let end = Math.min(text.length, offset + 48_000);
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      this.sql.exec('INSERT INTO parts VALUES(?,?,?,?)', id, name, index, text.slice(offset, end));
      offset = end;
    }
  }

  private part<T>(id: string, name: string): T | undefined {
    const rows = this.sql
      .exec<{ text: string }>('SELECT text FROM parts WHERE jobId=? AND name=? ORDER BY part', id, name)
      .toArray();
    return rows.length ? (JSON.parse(rows.map((r) => r.text).join('')) as T) : undefined;
  }

  private expire(): void {
    this.sql.exec(
      'DELETE FROM jobs WHERE completedAt <= ? OR (completedAt IS NULL AND createdAt <= ?)',
      Date.now() - WEEK,
      Date.now() - WEEK,
    );
  }

  private async schedule(): Promise<void> {
    const active = this.sql.exec("SELECT id FROM jobs WHERE status IN ('queued','running') LIMIT 1").toArray().length;
    const last = this.sql.exec('SELECT min(completedAt) AS oldest FROM jobs').one().oldest;
    if (active) await this.state.storage.setAlarm(Date.now());
    else if (typeof last === 'number') await this.state.storage.setAlarm(last + WEEK);
    else await this.state.storage.deleteAlarm();
  }

  async fetch(request: Request): Promise<Response> {
    const owner = request.headers.get('X-Teacher-Id') || '';
    if (!UUID.test(owner)) return jsonResponse({ error: '승인된 교사만 작업을 열 수 있습니다.' }, 401);
    const path = new URL(request.url).pathname;
    this.expire();
    try {
      if (path === '/' && request.method === 'POST')
        return await this.enqueue(owner, await request.json().catch(() => null));
      if (path === '/' && request.method === 'GET')
        return await this.page(owner, new URL(request.url).searchParams.get('cursor'));
      const [, id, action] = path.split('/');
      if (id === 'case' && UUID.test(action || '') && path === '/case/' + action && request.method === 'DELETE') {
        this.sql.exec('DELETE FROM jobs WHERE caseId=?', action);
        return jsonResponse({ ok: true });
      }
      if (!UUID.test(id || '') || path !== '/' + id + (action ? '/' + action : ''))
        return jsonResponse({ error: '잘못된 작업 경로입니다.' }, 404);
      const record = this.row(id);
      if (!record || record.owner !== owner) return jsonResponse({ error: '작업을 찾을 수 없습니다.' }, 404);
      if (!(await ownedCaseIds(this.env, owner, [String(record.caseId)])).size) {
        this.sql.exec('DELETE FROM jobs WHERE caseId=?', record.caseId);
        return jsonResponse({ error: '작업을 찾을 수 없습니다.' }, 404);
      }
      const current = this.row(id);
      if (!current) return jsonResponse({ error: '작업을 찾을 수 없습니다.' }, 404);
      if (request.method === 'GET' && !action) {
        return jsonResponse({
          job: summary(current),
          ...(current.status === 'completed' ? { result: this.part(id, 'result') } : {}),
        });
      }
      if (request.method === 'POST' && (action === 'read' || action === 'applied' || action === 'stop')) {
        if (action === 'stop' && current.kind === 'batch')
          this.sql.exec('UPDATE jobs SET stopRequested=1 WHERE id=?', id);
        else if (action === 'read') this.sql.exec('UPDATE jobs SET isRead=1 WHERE id=?', id);
        else if (action === 'applied' && current.status === 'completed')
          this.sql.exec('UPDATE jobs SET applied=1 WHERE id=?', id);
        else return jsonResponse({ error: '이 작업에는 적용할 수 없습니다.' }, 409);
        return jsonResponse({ job: summary(this.row(id)!) });
      }
      return jsonResponse({ error: '지원하지 않는 작업입니다.' }, 405);
    } catch (err) {
      if (err instanceof ApiHttpError) return jsonResponse({ error: err.message }, err.status);
      return jsonResponse({ error: '작업을 확인하지 못했습니다. 잠시 뒤 다시 시도해 주세요.' }, 503);
    }
  }

  private async page(owner: string, cursor: string | null): Promise<Response> {
    const limit = 100;
    const [time, id] = cursor?.split('.') ?? [];
    if (cursor && (!/^\d{1,15}$/.test(time) || !UUID.test(id || '') || time + '.' + id !== cursor)) {
      return jsonResponse({ error: '작업 목록 위치가 올바르지 않습니다.' }, 400);
    }
    const rows = (
      cursor
        ? this.sql.exec(
            'SELECT * FROM jobs WHERE (createdAt,id) < (?,?) ORDER BY createdAt DESC,id DESC LIMIT ?',
            Number(time),
            id,
            limit + 1,
          )
        : this.sql.exec('SELECT * FROM jobs ORDER BY createdAt DESC,id DESC LIMIT ?', limit + 1)
    ).toArray();
    const page = rows.slice(0, limit);
    const cases = [...new Set(page.map((row) => String(row.caseId)))];
    const visible = await ownedCaseIds(this.env, owner, cases);
    for (const caseId of cases) if (!visible.has(caseId)) this.sql.exec('DELETE FROM jobs WHERE caseId=?', caseId);
    const last = page.at(-1);
    return jsonResponse({
      jobs: page.filter((row) => visible.has(String(row.caseId))).map(summary),
      ...(rows.length > limit && last ? { nextCursor: last.createdAt + '.' + last.id } : {}),
    });
  }

  private async enqueue(owner: string, raw: unknown): Promise<Response> {
    const data = parseRequest(raw);
    if (!(await ownedCaseIds(this.env, owner, [data.caseId])).size)
      return jsonResponse({ error: '저장한 사례를 찾을 수 없습니다. 사례를 저장한 후 다시 시도해 주세요.' }, 404);
    const fingerprint = await digest(
      sortedJson([data.caseId, data.kind, data.stage, data.targetId ?? '', data.sourceKey, data.input]),
    );
    const prior = this.sql
      .exec('SELECT j.* FROM jobs j JOIN requests r ON j.id=r.jobId WHERE r.id=?', data.requestId)
      .toArray()[0];
    if (prior) {
      if (prior.signature !== fingerprint) return jsonResponse({ error: '다른 요청에 사용된 작업 번호입니다.' }, 409);
      return jsonResponse({ job: summary(prior) }, 202);
    }
    const duplicate = this.sql
      .exec("SELECT * FROM jobs WHERE signature=? AND status IN ('queued','running') LIMIT 1", fingerprint)
      .toArray()[0];
    if (duplicate) {
      this.sql.exec('INSERT INTO requests VALUES(?,?)', data.requestId, duplicate.id);
      return jsonResponse({ job: summary(duplicate) }, 202);
    }
    const count = this.sql.exec("SELECT count(*) AS count FROM jobs WHERE status IN ('queued','running')").one().count;
    if (Number(count) >= MAX_ACTIVE)
      return jsonResponse({ error: '진행 중인 작업이 많습니다. 작업이 끝난 뒤 다시 요청해 주세요.' }, 429);
    const id = crypto.randomUUID();
    this.state.storage.transactionSync(() => {
      this.sql.exec(
        `INSERT INTO jobs(id,owner,caseId,stage,kind,targetId,sourceKey,signature,status,createdAt)
        VALUES(?,?,?,?,?,?,?,?,'queued',?)`,
        id,
        owner,
        data.caseId,
        data.stage,
        data.kind,
        data.targetId ?? '',
        data.sourceKey,
        fingerprint,
        Date.now(),
      );
      this.sql.exec('INSERT INTO requests VALUES(?,?)', data.requestId, id);
      this.writePart(id, 'input', data.input);
    });
    await this.state.storage.setAlarm(Date.now());
    return jsonResponse({ job: summary(this.row(id)!) }, 202);
  }

  alarm(): Promise<void> {
    if (!this.draining)
      this.draining = this.drainOne().finally(() => {
        this.draining = undefined;
      });
    return this.draining;
  }

  private async drainOne(): Promise<void> {
    this.expire();
    const record = this.sql
      .exec("SELECT * FROM jobs WHERE status IN ('running','queued') ORDER BY status DESC, createdAt, id LIMIT 1")
      .toArray()[0];
    if (record) {
      // A future alarm also wakes the job if this invocation dies during a remote request.
      await this.state.storage.setAlarm(Date.now() + 14 * 60_000);
      await this.run(record);
    }
    await this.schedule();
  }

  private async run(record: Row): Promise<void> {
    const id = String(record.id);
    const owner = String(record.owner);
    this.sql.exec("UPDATE jobs SET status='running' WHERE id=?", id);
    try {
      if (!(await ownedCaseIds(this.env, owner, [String(record.caseId)])).size) {
        this.sql.exec('DELETE FROM jobs WHERE id=?', id);
        return;
      }
      // Re-read current membership, including revocation, without keeping the user's sign-in token.
      const response = await sbAdminFetch(this.env, '/auth/v1/admin/users/' + owner);
      if (!response.ok) throw new JobFailure('교사 계정을 확인할 수 없습니다.', response.status === 404 ? 403 : 503);
      const role = classifyAccess((await response.json()) as SupabaseUserRecord, this.env).role;
      if (!role) throw new JobFailure('승인된 교사만 AI 기능을 사용할 수 있습니다.', 403);
      const input = this.part<Record<string, unknown>>(id, 'input');
      if (!input) return;
      const kind = record.kind as AiJobKind;
      const start = Date.now();
      const occurrences = new Map<string, number>();
      const pending = new Set<Promise<unknown>>();
      const transport: AiTransport = <T>(path: string, init: RequestInit) => {
        const task = this.operation<T>(id, owner, role, path, init, start, occurrences);
        pending.add(task);
        task.then(
          () => pending.delete(task),
          () => pending.delete(task),
        );
        return task;
      };
      let result = this.part<AiJobResult>(id, 'result');
      if (!result) {
        try {
          result = await executeAiJob(kind, input as unknown as AiJobInputs[AiJobKind], transport, {
            beforeBatchSlot: async (index) => {
              const current = this.row(id);
              if (!current) return false;
              // On replay, preserve the work done before the teacher pressed stop.
              if (index <= Number(current.batchStarted)) return true;
              if (current.stopRequested) return false;
              if (Date.now() - start > ALARM_BUDGET) throw new AiJobYield();
              this.sql.exec('UPDATE jobs SET batchStarted=? WHERE id=?', index, id);
              return true;
            },
          });
        } finally {
          await Promise.allSettled([...pending]);
        }
        if (!this.row(id)) return;
        this.state.storage.transactionSync(() => this.writePart(id, 'result', result));
      }
      if ((kind === 'reconstruct' || kind === 'batch') && result && 'items' in result && result.items.length) {
        const params = (
          kind === 'batch' ? (input.slots as Record<string, unknown>[])[0] : input
        ) as AiJobInputs['reconstruct'];
        const rows = reconstructedItemRows(result.items as ReconstructedItem[], owner, {
          ...params,
          caseId: String(record.caseId),
        });
        const log = await sbAdminFetch(this.env, '/rest/v1/reconstructed_items?on_conflict=id', {
          method: 'POST',
          headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
          body: JSON.stringify(rows),
        }).catch(() => null);
        // The case and AI result remain available even when the optional generated-item history is unavailable.
        if (!log?.ok) console.warn('ai_job_item_history_unavailable', log?.status ?? 503);
      }
      this.finish(id);
    } catch (err) {
      if (err instanceof AiJobYield) return;
      if (this.env.APP_ENV === 'local-stack' && !(err instanceof ApiHttpError))
        console.error('local_ai_job_error', err);
      const error: AiJobError =
        err instanceof ApiHttpError
          ? {
              status: err.status,
              message: err.message,
              ...(err instanceof JobFailure && err.code ? { code: err.code } : {}),
              ...(err instanceof JobFailure && err.tiersAttempted ? { tiersAttempted: err.tiersAttempted } : {}),
            }
          : { status: 503, message: '작업을 완료하지 못했습니다. 다시 요청해 주세요.' };
      this.finish(id, error);
    }
  }

  private finish(id: string, error?: AiJobError): void {
    this.state.storage.transactionSync(() => {
      this.sql.exec(
        'UPDATE jobs SET status=?, completedAt=?, error=?, isRead=0 WHERE id=?',
        error ? 'failed' : 'completed',
        Date.now(),
        error ? JSON.stringify(error) : null,
        id,
      );
      this.sql.exec('DELETE FROM parts WHERE jobId=? AND name!=?', id, error ? '' : 'result');
    });
  }

  private async operation<T>(
    id: string,
    owner: string,
    role: 'master' | 'teacher',
    path: string,
    init: RequestInit,
    start: number,
    occurrences: Map<string, number>,
  ): Promise<T> {
    if (!this.row(id)) throw new JobFailure('삭제된 사례입니다.', 404);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    const hash = await digest(sortedJson([path, body]));
    const n = occurrences.get(hash) ?? 0;
    occurrences.set(hash, n + 1);
    const key = 'step:' + hash + ':' + n;
    const saved = this.part<ProviderReply | 'pending'>(id, key);
    if (saved === 'pending')
      throw new JobFailure('이전 AI 호출의 응답을 확인할 수 없습니다. 다시 요청해 주세요.', 503, 'AI_CALL_INTERRUPTED');
    let reply = saved;
    if (!reply) {
      if (Date.now() - start > ALARM_BUDGET) throw new AiJobYield();
      if (isRecord(body.image) && typeof body.image.photoId === 'string') {
        const photo = await readOwnedPhoto(this.env, owner, body.image.photoId);
        if (!photo.ok) throw new JobFailure('사진이 삭제되었거나 보관 기간이 지났습니다.', photo.status);
        body.image = {
          base64: bytesToBase64(new Uint8Array(await photo.arrayBuffer())),
          mimeType: photo.headers.get('Content-Type'),
        };
      }
      if (!this.row(id)) throw new JobFailure('삭제된 사례입니다.', 404);
      // A restarted worker must never automatically charge again for an indeterminate call.
      this.state.storage.transactionSync(() => this.writePart(id, key, 'pending'));
      const response = await this.callProvider(owner, role, path, body);
      reply = { status: response.status, data: (await response.json()) as Record<string, unknown> };
      if (!this.row(id)) throw new JobFailure('삭제된 사례입니다.', 404);
      this.state.storage.transactionSync(() => this.writePart(id, key, reply));
    }
    if (reply.status < 200 || reply.status >= 300) {
      throw new JobFailure(
        String(reply.data.error || 'AI 요청을 처리할 수 없습니다.'),
        reply.status,
        typeof reply.data.code === 'string' ? reply.data.code : undefined,
        Array.isArray(reply.data.tiersAttempted)
          ? reply.data.tiersAttempted.filter((tier): tier is string => typeof tier === 'string')
          : undefined,
      );
    }
    return reply.data as T;
  }

  private async callProvider(
    owner: string,
    role: 'master' | 'teacher',
    path: string,
    body: Record<string, unknown>,
  ): Promise<Response> {
    if (this.env.APP_ENV === 'local-stack' && this.env.LOCAL_AI_FIXTURE_URL) {
      const fixture = new URL(this.env.LOCAL_AI_FIXTURE_URL);
      if (fixture.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(fixture.hostname)) {
        return fetch(fixture, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path, body }),
          redirect: 'manual',
        });
      }
    }
    return processAiOperation(this.env, owner, role, path.slice('/api/ai'.length), body);
  }
}

type AiJobResult = Awaited<ReturnType<typeof executeAiJob>>;
