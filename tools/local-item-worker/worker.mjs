#!/usr/bin/env node
/**
 * 배움잇다 (`baeum-receipt`) Mac mini full-pipeline local item worker (Node 24+/26, ZERO npm dependencies).
 *
 *   node worker.mjs [--runtime DIR]                           poll /api/local-worker every pollMs (default 3s) until SIGINT/SIGTERM
 *   node worker.mjs --once [--runtime DIR]                    one claim (+ job if claimed), then exit
 *   node worker.mjs --check [--probe-login] [--runtime DIR]   network-free capability check (claude, codex auth, magick, g3A_11i.png)
 *   node worker.mjs --dry-run SOURCE.json --out DIR [--runtime DIR]
 *                                                             run full local pipeline without Cloudflare Worker network calls;
 *                                                             writes result.json, illustration.webp, illustration.png, report.json
 *
 * Logs are structured JSONL and NEVER contain problem text, student data, teacher notes or secrets (enforced by log.mjs).
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectCapabilities, withRuntime } from './capabilities.mjs';
import { probeClaudeLogin } from './claude.mjs';
import { createWorkerClient, parseJob, WorkerApiError } from './client.mjs';
import { ConfigError, DEFAULT_RUNTIME, loadConfig, TOOL_DIR, VERSION } from './config.mjs';
import { createLogger } from './log.mjs';
import { JobFailure, runJob } from './pipeline.mjs';
import { loadGuidelines } from './prompts.mjs';
import { createRunner } from './runner.mjs';
import { JOB_KINDS } from './validate.mjs';

export const BACKOFF_MIN_MS = 3_000;
export const BACKOFF_MAX_MS = 60_000;
export const LOGIN_RETRY_MS = 10 * 60_000;
export const CLAUDE_LIMIT_PAUSE_MS = 15 * 60_000;

const USAGE = '사용법: worker.mjs [--once] [--check [--probe-login]] [--dry-run SOURCE.json --out DIR] [--runtime 절대경로]';

export function parseArgs(argv) {
  const args = {
    once: false,
    check: false,
    probeLogin: false,
    dryRun: null,
    out: null,
    runtime: process.env.BAEUM_LIW_RUNTIME || DEFAULT_RUNTIME,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--once') args.once = true;
    else if (arg === '--check') args.check = true;
    else if (arg === '--probe-login') args.probeLogin = true;
    else if (arg === '--dry-run' && argv[i + 1]) args.dryRun = path.resolve(argv[++i]);
    else if (arg === '--out' && argv[i + 1]) args.out = path.resolve(argv[++i]);
    else if (arg === '--runtime' && argv[i + 1]) args.runtime = path.resolve(argv[++i]);
    else throw new ConfigError(USAGE);
  }
  if (Boolean(args.dryRun) !== Boolean(args.out)) throw new ConfigError('--dry-run 과 --out 은 함께 지정해야 합니다.');
  if (args.probeLogin && !args.check) throw new ConfigError('--probe-login 은 --check 와 함께 사용합니다.');
  if ([args.once, args.check, Boolean(args.dryRun)].filter(Boolean).length > 1) throw new ConfigError(USAGE);
  return args;
}

export function sleep(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, Math.max(0, ms));
    const onAbort = () => { clearTimeout(timer); resolve(); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Tracks GPT Image 2 bridge cooldown when usage limit / auth / model errors occur. */
export function createImageState({ capabilities, cooldownMs, now = Date.now }) {
  let downUntil = 0;
  return {
    available: () => Boolean(capabilities.image) && now() >= downUntil,
    markDown(code) {
      if (code !== 'image-failed') downUntil = now() + cooldownMs;
    },
    downUntil: () => downUntil,
  };
}

/**
 * Main polling loop. External collaborators are injectable for testing.
 */
export async function runWorker(deps, { once = false } = {}) {
  const {
    cfg,
    secret,
    run,
    log,
    guidelines,
    capabilities,
    fetchImpl = globalThis.fetch,
    now = Date.now,
    sleepImpl = sleep,
    signal,
  } = deps;
  const makeWorkDir = deps.makeWorkDir ?? (() => mkdtempSync(path.join(os.tmpdir(), 'baeum-liw-')));
  const client = createWorkerClient({ cfg, secret, version: VERSION, fetchImpl });
  const imageState = deps.imageState ?? createImageState({ capabilities, cooldownMs: cfg.image.cooldownMs, now });
  const stats = { claims: 0, done: 0, failed: 0, dropped: 0, heartbeats: 0 };

  let backoffMs = 0;
  let pausedUntil = 0;
  let lastHeartbeatAt = 0;
  let loginOk = !deps.checkLogin;

  const currentCapabilities = () => ({
    text: capabilities.text,
    image: imageState.available(),
    styleRef: Boolean(capabilities.styleRef),
  });

  const maybeHeartbeat = async ({ force = false, status = 'online', pausedUntilIso = null } = {}) => {
    if (!force && now() - lastHeartbeatAt < cfg.heartbeatMs) return;
    try {
      const res = await client.heartbeat({ capabilities: currentCapabilities(), status, pausedUntil: pausedUntilIso });
      lastHeartbeatAt = now();
      stats.heartbeats++;
      if (res.status !== 200) log('heartbeat_refused', { status: res.status });
    } catch (error) {
      log('heartbeat_error', { code: error instanceof WorkerApiError ? error.code : 'error' });
    }
  };

  const safeFail = async (job, code, message) => {
    try {
      const res = await client.fail({ jobId: job.id, leaseToken: job.leaseToken, code, message });
      log('fail_sent', { jobId: job.id, status: res.status });
    } catch (error) {
      log('fail_unsent', { jobId: job.id, code: error instanceof WorkerApiError ? error.code : 'error' });
    }
  };

  const sendFinish = async (job, result, startedAt) => {
    const deadline = startedAt + job.leaseSeconds * 1000 - 2_000;
    let response = null;
    for (let tries = 0; tries < 3 && !response; tries++) {
      try {
        response = await client.finish({
          jobId: job.id,
          leaseToken: job.leaseToken,
          model: result.model,
          result: result.result,
        });
      } catch (error) {
        log('finish_retry', { jobId: job.id, code: error instanceof WorkerApiError ? error.code : 'error' });
        if (now() + 3_000 >= deadline) break;
        await sleepImpl(2_000 * (tries + 1), signal);
      }
      if (response && response.status >= 500 && tries < 2 && now() + 3_000 < deadline) {
        response = null;
        await sleepImpl(2_000 * (tries + 1), signal);
      }
    }
    if (!response) {
      stats.failed++;
      await safeFail(job, 'finish-unreachable', 'Could not deliver finish payload before lease expiry');
      return 'failed';
    }
    if (response.status === 200 && response.body?.ok !== false) {
      stats.done++;
      log('job_done', {
        jobId: job.id,
        kind: job.kind,
        ms: now() - startedAt,
        model: result.model,
        authorAttempts: result.report.attempts.author,
        verifyAttempts: result.report.attempts.verify,
        illAttempts: result.report.attempts.illustration,
      });
      return 'done';
    }
    if (response.status === 409) {
      stats.dropped++;
      log('job_dropped', { jobId: job.id, code: String(response.body?.code ?? 'conflict') });
      return 'dropped';
    }
    stats.failed++;
    log('job_failed', { jobId: job.id, code: `finish-${response.status}`, ms: now() - startedAt });
    await safeFail(job, `finish-${response.status}`, `finish rejected with HTTP ${response.status}`);
    return 'failed';
  };

  const handleJob = async job => {
    const startedAt = now();
    const workDir = makeWorkDir();
    log('job_start', { jobId: job.id, kind: job.kind, attempt: job.attempt, leaseSeconds: job.leaseSeconds });
    try {
      const uploadIllustration = async ({ caseId, mimeType, base64, width, height, alt, prompt }) => {
        const res = await client.uploadIllustration({
          jobId: job.id,
          leaseToken: job.leaseToken,
          caseId,
          mimeType,
          base64,
          width,
          height,
          alt,
          prompt,
        });
        if (res.status === 200 && res.body?.ok === true && res.body?.illustration) {
          return res.body.illustration;
        }
        return null;
      };

      let result;
      try {
        result = await runJob({
          job,
          cfg,
          run,
          guidelines,
          capabilities,
          imageState,
          workDir,
          uploadIllustration,
          log: (event, fields) => log(event, { jobId: job.id, ...fields }),
          now,
          startedAt,
        });
      } catch (error) {
        const known = error instanceof JobFailure;
        const code = known ? error.code : 'internal';
        const message = known ? error.userMessage : 'local worker internal error';
        if (/-limit\b/.test(code)) {
          pausedUntil = now() + CLAUDE_LIMIT_PAUSE_MS;
          log('claude_limit_pause', { minutes: CLAUDE_LIMIT_PAUSE_MS / 60_000 });
          await maybeHeartbeat({ force: true, status: 'paused', pausedUntilIso: new Date(pausedUntil).toISOString() });
        }
        if (/-auth\b/.test(code)) {
          loginOk = !deps.checkLogin;
          log('claude_login_lost', {});
        }
        stats.failed++;
        log('job_failed', { jobId: job.id, kind: job.kind, code, ms: now() - startedAt });
        await safeFail(job, code, message);
        return 'failed';
      }

      return await sendFinish(job, result, startedAt);
    } finally {
      try { rmSync(workDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  };

  log('worker_start', {
    version: VERSION,
    workerId: cfg.workerId,
    text: capabilities.text,
    image: capabilities.image,
    styleRef: capabilities.styleRef,
    pollMs: cfg.pollMs,
    once,
  });

  while (!signal?.aborted) {
    if (now() < pausedUntil) {
      await maybeHeartbeat({ status: 'paused', pausedUntilIso: new Date(pausedUntil).toISOString() });
      if (once) break;
      await sleepImpl(Math.min(cfg.heartbeatMs, pausedUntil - now()), signal);
      continue;
    }

    if (!loginOk) {
      const login = await deps.checkLogin();
      if (!login.ok) {
        const retryAt = now() + LOGIN_RETRY_MS;
        log('claude_login_failed', { code: login.code, retryMinutes: LOGIN_RETRY_MS / 60_000 });
        await maybeHeartbeat({ force: true, status: 'paused', pausedUntilIso: new Date(retryAt).toISOString() });
        if (once) break;
        await sleepImpl(LOGIN_RETRY_MS, signal);
        continue;
      }
      loginOk = true;
      log('claude_login_ok', {});
      await maybeHeartbeat({ force: true, status: 'online', pausedUntilIso: null });
    } else {
      await maybeHeartbeat({ status: 'online', pausedUntilIso: null });
    }

    let response;
    try {
      stats.claims++;
      response = await client.claim({ capabilities: currentCapabilities(), leaseSeconds: cfg.leaseSeconds });
    } catch (error) {
      backoffMs = Math.min(backoffMs ? backoffMs * 2 : BACKOFF_MIN_MS, BACKOFF_MAX_MS);
      log('claim_error', { code: error instanceof WorkerApiError ? error.code : 'error', backoffMs });
      if (once) break;
      await sleepImpl(backoffMs, signal);
      continue;
    }

    if (response.status !== 200) {
      backoffMs = Math.min(backoffMs ? backoffMs * 2 : BACKOFF_MIN_MS, BACKOFF_MAX_MS);
      log('claim_refused', { status: response.status, backoffMs });
      if (once) break;
      await sleepImpl(backoffMs, signal);
      continue;
    }

    backoffMs = 0;
    const pollAfterMs = Math.min(
      60_000,
      Math.max(1_000, Number.isFinite(Number(response.body.pollAfterMs)) ? Number(response.body.pollAfterMs) : cfg.pollMs),
    );

    if (response.body.job) {
      const job = parseJob(response.body.job);
      if (!job) log('job_invalid', {});
      else await handleJob(job);
      if (once) break;
      continue; // Claim next job immediately when busy
    }

    if (once) break;
    await sleepImpl(response.body.enabled === false ? Math.max(pollAfterMs, 15_000) : pollAfterMs, signal);
  }

  log('worker_stop', { ...stats });
  return stats;
}

/**
 * `--check`: network-free capability check (claude, codex auth, magick, styleRef `g3A_11i.png`).
 * Pass `--probe-login` to additionally run a live 1-token Claude login probe.
 */
export async function checkCommand({ runtime, probeLogin = false, run = createRunner(), env = process.env }) {
  const loaded = loadConfig({ runtime, env, network: false });
  const cfg = withRuntime(loaded.config);
  const capabilities = await detectCapabilities(run, cfg);
  let login = null;
  if (probeLogin) {
    const probeDir = mkdtempSync(path.join(os.tmpdir(), 'baeum-liw-check-'));
    try {
      login = capabilities.text ? await probeClaudeLogin(run, { ...cfg, probeDir }) : { ok: false, code: 'claude-missing' };
    } finally {
      rmSync(probeDir, { recursive: true, force: true });
    }
  }
  const ok = Boolean(capabilities.text) && Boolean(capabilities.styleRef) && Boolean(capabilities.detail.magick) && (!probeLogin || Boolean(login?.ok));
  return {
    ok,
    network: probeLogin ? 'claude-login-probe' : 'none',
    ...(probeLogin ? { claudeLogin: login.code } : {}),
    version: VERSION,
    runtime,
    configFile: loaded.configPath,
    capabilities: {
      text: capabilities.text,
      image: capabilities.image,
      styleRef: capabilities.styleRef,
    },
    detail: capabilities.detail,
    models: cfg.models,
    pollMs: cfg.pollMs,
    claudeConfigDir: cfg.claudeConfigDir || '(기본 ~/.claude)',
    imageBridge: cfg.image.bridge || '(없음)',
    styleRef: cfg.image.styleRef || '(없음)',
    codexHome: cfg.image.codexHome || '(기본 ~/.codex)',
  };
}

/**
 * `--dry-run SOURCE.json --out DIR`: runs the complete local pipeline without network calls to Cloudflare Worker.
 * Writes `result.json`, `illustration.webp` & `illustration.png` (for each generated illustration), and `report.json`.
 */
export async function dryRunCommand({ sourceFile, out, runtime, run = createRunner(), env = process.env, now = Date.now }) {
  const loaded = loadConfig({ runtime, env, network: false });
  const controller = new AbortController();
  const cfg = withRuntime(loaded.config, { signal: controller.signal });
  const raw = JSON.parse(readFileSync(sourceFile, 'utf8'));

  const kind = JOB_KINDS.includes(raw.kind) ? raw.kind : 'reconstruct';
  const payload = raw.payload && typeof raw.payload === 'object' ? raw.payload : raw;
  const job = parseJob({
    id: '00000000-0000-4000-8000-000000000000',
    teacherId: 'dry-run-teacher',
    kind,
    leaseToken: '00000000-0000-4000-8000-000000000001',
    leaseSeconds: Number(raw.leaseSeconds) || 300,
    attempt: 1,
    payload,
  });
  if (!job) throw new ConfigError('샘플 JSON 형식이 올바르지 않습니다.');

  mkdirSync(out, { recursive: true });
  const workDir = path.join(out, 'work');
  rmSync(workDir, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true, mode: 0o700 });

  const capabilities = await detectCapabilities(run, cfg);
  const imageState = createImageState({ capabilities, cooldownMs: cfg.image.cooldownMs, now });
  const events = [];
  const log = createLogger({ write: line => events.push(JSON.parse(line)) });
  const startedAt = now();

  const onSignal = () => controller.abort();
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const writtenIllustrations = [];
  const dryUploadIllustration = async ({ mimeType, width, height, alt, prompt, files, itemIndex }) => {
    const suffix = itemIndex > 0 ? `-${itemIndex + 1}` : '';
    const webpName = `illustration${suffix}.webp`;
    const pngName = `illustration${suffix}.png`;
    copyFileSync(files.webp, path.join(out, webpName));
    copyFileSync(files.reviewPng, path.join(out, pngName));
    writtenIllustrations.push({ itemIndex, webp: webpName, png: pngName, width, height });
    return {
      id: `inline-dryrun-${itemIndex + 1}`,
      alt,
      width,
      height,
      mimeType,
      prompt,
      source: 'local-gpt-image-2',
    };
  };

  let outcome;
  try {
    const res = await runJob({
      job,
      cfg,
      run,
      guidelines: loadGuidelines(TOOL_DIR),
      capabilities,
      imageState,
      workDir,
      uploadIllustration: dryUploadIllustration,
      log,
      now,
      startedAt,
    });
    writeFileSync(path.join(out, 'result.json'), `${JSON.stringify(res.result, null, 2)}\n`);
    outcome = {
      ok: true,
      kind: job.kind,
      wallMs: now() - startedAt,
      model: res.model,
      capabilities: { text: capabilities.text, image: capabilities.image, styleRef: capabilities.styleRef },
      illustrations: writtenIllustrations,
      report: res.report,
    };
  } catch (error) {
    if (!(error instanceof JobFailure)) throw error;
    outcome = {
      ok: false,
      kind: job.kind,
      wallMs: now() - startedAt,
      code: error.code,
      message: error.userMessage,
      capabilities: { text: capabilities.text, image: capabilities.image, styleRef: capabilities.styleRef },
      report: error.report ?? null,
    };
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
  outcome.events = events;
  writeFileSync(path.join(out, 'report.json'), `${JSON.stringify(outcome, null, 2)}\n`);
  return outcome;
}

async function serve(args) {
  const loaded = loadConfig({ runtime: args.runtime, network: true });
  const log = createLogger();
  if (!loaded.config.enabled) {
    log('worker_disabled', {});
    return 0;
  }
  const controller = new AbortController();
  const cfg = withRuntime(loaded.config, { signal: controller.signal });
  const run = createRunner();
  const capabilities = await detectCapabilities(run, cfg);
  const probeDir = mkdtempSync(path.join(os.tmpdir(), 'baeum-liw-login-'));
  const checkLogin = () => probeClaudeLogin(run, { ...cfg, probeDir });

  let stopping = false;
  const stop = name => {
    if (stopping) return;
    stopping = true;
    log('signal', { name });
    controller.abort();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));

  try {
    await runWorker(
      {
        cfg,
        secret: loaded.secret,
        run,
        log,
        guidelines: loadGuidelines(TOOL_DIR),
        capabilities,
        checkLogin,
        signal: controller.signal,
      },
      { once: args.once },
    );
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
  return 0;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.check) {
    const report = await checkCommand({ runtime: args.runtime, probeLogin: args.probeLogin });
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  }
  if (args.dryRun) {
    const outcome = await dryRunCommand({ sourceFile: args.dryRun, out: args.out, runtime: args.runtime });
    const { events, report, ...summary } = outcome;
    console.log(JSON.stringify({ ...summary, attempts: report?.attempts ?? null, out: args.out }, null, 2));
    return outcome.ok ? 0 : 2;
  }
  return serve(args);
}

const invokedDirectly = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main().then(
    code => { process.exitCode = code; },
    error => {
      console.error(error instanceof ConfigError ? error.message : '작업기가 예기치 않게 멈췄습니다.');
      if (process.env.BAEUM_LIW_DEBUG === '1' && !(error instanceof ConfigError)) console.error(error?.stack ?? error);
      process.exitCode = 1;
    },
  );
}
