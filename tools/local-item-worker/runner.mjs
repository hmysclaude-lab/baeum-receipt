/**
 * Subprocess execution boundary. No shell is ever invoked (`shell: false`).
 * Every child gets a timeout, an output byte cap, and its own process group (`detached: true`)
 * so a hung `claude` CLI, ImageMagick call, or stalled Python image bridge is terminated cleanly with its descendants.
 */
import { spawn } from 'node:child_process';

export const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

function killTree(child, signal = 'SIGKILL') {
  if (!child.pid) return;
  try { process.kill(-child.pid, signal); }
  catch { try { child.kill(signal); } catch { /* already gone */ } }
}

export function createRunner({ spawnImpl = spawn, graceMs = 1500 } = {}) {
  return function run(command, args = [], options = {}) {
    const { cwd, env, input, timeoutMs = 60_000, maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES, signal } = options;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false, truncated: false, aborted: true, durationMs: 0 });
        return;
      }
      const started = Date.now();
      let child;
      try {
        child = spawnImpl(command, args, {
          cwd,
          env,
          shell: false,
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (error) {
        reject(error);
        return;
      }
      const out = [];
      const err = [];
      let outBytes = 0;
      let errBytes = 0;
      let timedOut = false;
      let truncated = false;
      let aborted = false;
      let settled = false;
      let hardKill = null;

      const stop = () => {
        killTree(child, 'SIGTERM');
        hardKill = setTimeout(() => killTree(child, 'SIGKILL'), graceMs);
        hardKill.unref?.();
      };
      const timer = setTimeout(() => { timedOut = true; stop(); }, Math.max(1, timeoutMs));
      const onAbort = () => { aborted = true; stop(); };
      signal?.addEventListener('abort', onAbort, { once: true });

      const finish = (code, sig) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(hardKill);
        signal?.removeEventListener('abort', onAbort);
        killTree(child, 'SIGKILL');
        resolve({
          code,
          signal: sig,
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
          timedOut,
          truncated,
          aborted,
          durationMs: Date.now() - started,
        });
      };

      child.on('error', error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(hardKill);
        signal?.removeEventListener('abort', onAbort);
        reject(error);
      });
      child.stdout.on('data', chunk => {
        outBytes += chunk.length;
        if (outBytes > maxOutputBytes) {
          if (!truncated) { truncated = true; stop(); }
          return;
        }
        out.push(chunk);
      });
      child.stderr.on('data', chunk => {
        errBytes += chunk.length;
        if (errBytes > maxOutputBytes) return;
        err.push(chunk);
      });
      child.on('close', finish);
      child.stdin.on('error', () => { /* EPIPE when child exits before reading stdin */ });
      if (input !== undefined && input !== null) child.stdin.end(input);
      else child.stdin.end();
    });
  };
}

/** Minimal rebuilt environment for child processes: no ambient API keys, secrets or parent CLAUDE* env vars leak in. */
export function childEnvironment({ pathValue, home, extra = {} } = {}) {
  const env = {
    PATH: pathValue ?? process.env.PATH ?? '/usr/bin:/bin',
    HOME: home ?? process.env.HOME ?? '',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
  };
  for (const name of ['USER', 'LOGNAME', 'TMPDIR', 'SHELL']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return { ...env, ...extra };
}
