/**
 * HTTP client for 배움잇다 (`baeum-receipt`) Cloudflare Worker `/api/local-worker` endpoints:
 *   1. POST <endpoint>/heartbeat
 *   2. POST <endpoint>/claim
 *   3. POST <endpoint>/upload-illustration
 *   4. POST <endpoint>/finish
 *   5. POST <endpoint>/fail
 *
 * Every request carries `X-Baeum-Local-Worker-Key: <secret>`.
 * The secret never appears in URLs, logs or thrown errors.
 */
import { JOB_KINDS, WIRE } from './validate.mjs';

export class WorkerApiError extends Error {
  /** code: network | timeout — HTTP responses are returned as { status, body }, never thrown. */
  constructor(code) { super(code); this.name = 'WorkerApiError'; this.code = code; }
}

export function createWorkerClient({ cfg, secret, version, fetchImpl = globalThis.fetch }) {
  const baseUrl = String(cfg.endpoint).replace(/\/+$/, '');
  const headers = Object.freeze({
    'Content-Type': 'application/json',
    'X-Baeum-Local-Worker-Key': secret,
  });

  async function post(subpath, body, timeoutMs) {
    let response;
    try {
      response = await fetchImpl(`${baseUrl}${subpath}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new WorkerApiError(error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'network');
    }
    let data = null;
    try { data = await response.json(); } catch { /* non-JSON body treated as {} */ }
    return {
      status: response.status,
      body: data && typeof data === 'object' && !Array.isArray(data) ? data : {},
    };
  }

  const workerId = cfg.workerId;
  const safeVersion = String(version).slice(0, WIRE.versionChars);

  return {
    heartbeat: ({ capabilities, status = 'online', pausedUntil = null }) =>
      post('/heartbeat', {
        workerId,
        version: safeVersion,
        capabilities: {
          text: String(capabilities?.text ?? ''),
          image: Boolean(capabilities?.image),
          styleRef: Boolean(capabilities?.styleRef),
        },
        status: status === 'paused' ? 'paused' : 'online',
        pausedUntil: pausedUntil ? String(pausedUntil) : null,
      }, cfg.timeoutsMs.http),

    claim: ({ capabilities, leaseSeconds = cfg.leaseSeconds }) =>
      post('/claim', {
        workerId,
        version: safeVersion,
        capabilities: {
          text: String(capabilities?.text ?? ''),
          image: Boolean(capabilities?.image),
          styleRef: Boolean(capabilities?.styleRef),
        },
        leaseSeconds,
      }, cfg.timeoutsMs.http),

    uploadIllustration: ({ jobId, leaseToken, caseId, mimeType, base64, width, height, alt, prompt }) =>
      post('/upload-illustration', {
        workerId,
        jobId,
        leaseToken,
        caseId: caseId ? String(caseId) : '',
        mimeType,
        base64,
        width,
        height,
        alt,
        prompt,
      }, cfg.timeoutsMs.upload),

    finish: ({ jobId, leaseToken, model, result }) =>
      post('/finish', {
        workerId,
        jobId,
        leaseToken,
        model: String(model).slice(0, WIRE.modelChars),
        result,
      }, cfg.timeoutsMs.finish),

    fail: ({ jobId, leaseToken, code, message }) =>
      post('/fail', {
        workerId,
        jobId,
        leaseToken,
        code: String(code || 'failed').slice(0, WIRE.codeChars),
        message: String(message || '').slice(0, WIRE.messageChars),
      }, cfg.timeoutsMs.http),
  };
}

/** Validates a claimed job from `POST /claim`. Returns normalized job or null. */
export function parseJob(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = String(raw.id ?? '').trim();
  const leaseToken = String(raw.leaseToken ?? '').trim();
  if (!WIRE.jobId.test(id) || !WIRE.leaseToken.test(leaseToken)) return null;
  if (!JOB_KINDS.includes(raw.kind)) return null;
  const leaseSeconds = raw.leaseSeconds === undefined ? 300 : Number(raw.leaseSeconds);
  if (!Number.isFinite(leaseSeconds) || leaseSeconds < 30 || leaseSeconds > 3600) return null;
  const payload = raw.payload && typeof raw.payload === 'object' && !Array.isArray(raw.payload) ? raw.payload : {};
  return {
    id,
    teacherId: typeof raw.teacherId === 'string' ? raw.teacherId : '',
    kind: raw.kind,
    leaseToken,
    leaseSeconds,
    attempt: Number.isInteger(raw.attempt) && raw.attempt >= 1 ? raw.attempt : 1,
    payload,
  };
}
