#!/usr/bin/env node
/**
 * The local end-to-end stack: a pretend Supabase (./pretend-supabase), the Worker under `wrangler dev --local`
 * with a configuration and a variables file written here, and a client build whose Supabase address is the
 * pretend server. Nothing in it reads the repository's secret files or contacts production:
 *
 *   - The client is built by scripts/local-stack/vite.local.config.mjs, whose env directory is an empty folder
 *     under .build/ (Vite reads `.env*` files only from its env directory, so the repository root's .env.local
 *     is never read). The two VITE_ values are set here, in the build's process environment.
 *   - wrangler is started as `wrangler dev --local --config <run dir>/wrangler.jsonc --env-file <run dir>/
 *     worker.vars`, with the run directory as its working directory. wrangler (4.149) has two places where it
 *     reads variables: `.env` and `.env.local` of the working directory into its own environment, and
 *     `.dev.vars` next to the configuration file into the Worker. `--env-file` replaces both, and both
 *     directories are the run directory, which holds no such file. The repository's wrangler.jsonc is read only
 *     for what the Worker is (compatibility date and flags, the assets options, Durable Object bindings and
 *     migrations); its `vars`, which name production, are left out.
 *   - Child processes get a short list of environment variables (PATH, HOME, …), so no key in the caller's
 *     shell reaches the build or the Worker; wrangler's Cloudflare login directory is redirected into the run
 *     directory and its own outside calls (telemetry, update check, sample `request.cf` data) are turned off.
 *   - `proveIsolation` checks the result on the running Worker every time the stack starts.
 *
 * Use it from scripts with `startStack()` (tests/e2e/local-helpers.mjs wraps it), or by hand:
 *   node scripts/local-stack/stack.mjs            start, seed one case, keep running until Ctrl-C
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DUMMY_KEYS, createPretendSupabase } from './pretend-supabase/server.mjs';
import { USERS, caseRow } from './fixtures.mjs';

export const STACK_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(STACK_DIR, '../..');
export const BUILD_ROOT = path.join(STACK_DIR, '.build');

/** Three stacks can run side by side. Each takes three ports of 8801–8809: Worker, pretend Supabase, inspector. */
export const PORT_SLOTS = Object.freeze([
  Object.freeze({ worker: 8801, supabase: 8802, inspector: 8803 }),
  Object.freeze({ worker: 8804, supabase: 8805, inspector: 8806 }),
  Object.freeze({ worker: 8807, supabase: 8808, inspector: 8809 }),
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The Worker's whole set of variables. Every value is a dummy made for this stack. */
export function workerVars({ supabaseUrl, aiFixtureUrl }) {
  if (aiFixtureUrl && new URL(aiFixtureUrl).hostname !== "127.0.0.1") throw new Error("AI fixture must use local loopback");
  return {
    APP_ENV: 'local-stack',
    ...(aiFixtureUrl ? { LOCAL_AI_FIXTURE_URL: aiFixtureUrl } : {}),
    SUPABASE_URL: supabaseUrl,
    SUPABASE_ANON_KEY: DUMMY_KEYS.anon,
    SUPABASE_SERVICE_ROLE_KEY: DUMMY_KEYS.service,
    // Signs the teacher's 60-second live tickets; no personal API key is ever stored locally.
    KEY_ENCRYPTION_SECRET: 'local-stack-ticket-secret-not-a-real-secret',
    MASTER_EMAILS: USERS.master.email,
  };
}

/* ------------------------------------------------------------------ small tools */

function portBusy(port) {
  const listening = new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.setTimeout(600);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => resolve(false));
  });
  const unbindable = new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(true));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(false)));
  });
  return Promise.all([listening, unbindable]).then(([a, b]) => a || b);
}

function processTable() {
  const out = spawnSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' }).stdout || '';
  return out
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }));
}

function descendantsOf(pid) {
  const table = processTable();
  const found = [];
  const queue = [pid];
  while (queue.length) {
    const parent = queue.shift();
    for (const row of table) {
      if (row.ppid === parent && !found.includes(row.pid)) {
        found.push(row.pid);
        queue.push(row.pid);
      }
    }
  }
  return found;
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** When a process started, as `ps` prints it: tells a running owner from a new process that got its number. */
function processBirth(pid) {
  return (spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).stdout || '').trim();
}

let selfIdentity = null;
function self() {
  selfIdentity ??= { pid: process.pid, birth: processBirth(process.pid) };
  return selfIdentity;
}

const sameOwner = (a, b) => Boolean(a && b) && a.pid === b.pid && a.birth === b.birth;

function ownerRuns(owner) {
  return Boolean(owner) && Number.isInteger(owner.pid) && owner.pid > 0 && Boolean(owner.birth) && processBirth(owner.pid) === owner.birth;
}

function readOwner(file) {
  try {
    const owner = JSON.parse(fs.readFileSync(file, 'utf8'));
    return owner && Number.isInteger(owner.pid) ? owner : null;
  } catch {
    return null;
  }
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  }
}

/** JSON with comments and trailing commas (wrangler.jsonc) → object. */
function parseJsonc(text) {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += next;
        i += 1;
      } else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
    } else if (ch === '/' && next === '*') {
      i = text.indexOf('*/', i + 2);
      if (i < 0) break;
      i += 1;
    } else out += ch;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.DS_Store') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function tail(file, lines = 25) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').slice(-lines).join('\n');
  } catch {
    return '';
  }
}

/** Only these reach a child process: no key or token in the caller's shell can leak into the build or the Worker. */
function cleanEnv(extra = {}) {
  const env = {};
  for (const name of ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ']) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return { ...env, NO_COLOR: '1', FORCE_COLOR: '0', CI: '1', ...extra };
}

/* ------------------------------------------------------------------ client build */

function buildFingerprint(supabaseUrl) {
  const hash = createHash('sha256');
  const roots = ['src', 'public'].map((name) => path.join(REPO_ROOT, name));
  const single = ['index.html', 'vite.config.ts', 'package.json', 'package-lock.json', 'tsconfig.json', 'scripts/local-stack/vite.local.config.mjs'].map((name) =>
    path.join(REPO_ROOT, name),
  );
  const files = [...roots.flatMap((dir) => (fs.existsSync(dir) ? walkFiles(dir) : [])), ...single.filter((file) => fs.existsSync(file))].sort();
  for (const file of files) {
    const stat = fs.statSync(file);
    hash.update(`${path.relative(REPO_ROOT, file)}\0${stat.size}\0${Math.round(stat.mtimeMs)}\n`);
  }
  hash.update(`${supabaseUrl}\0${DUMMY_KEYS.anon}`);
  return hash.digest('hex');
}

/**
 * Looks at what was built: the pretend server's address must be baked in, and no address of a real Supabase
 * project may be. (supabase-js itself carries the text "*.supabase.co" as a pattern; that is not an address.)
 */
export function inspectClientBuild(dir, supabaseUrl) {
  if (!fs.existsSync(path.join(dir, 'index.html'))) throw new Error(`client build has no index.html: ${dir}`);
  const scripts = walkFiles(dir).filter((file) => file.endsWith('.js'));
  let pretend = 0;
  const real = new Set();
  for (const file of scripts) {
    const text = fs.readFileSync(file, 'utf8');
    if (text.includes(supabaseUrl)) pretend += 1;
    for (const m of text.matchAll(/https?:\/\/[a-z0-9-]+\.supabase\.(?:co|in|net)\b/gi)) real.add(m[0]);
  }
  if (!pretend) throw new Error(`client build does not contain the pretend Supabase address ${supabaseUrl}`);
  if (real.size) throw new Error(`client build contains a real Supabase address (${real.size} found); refusing to serve it`);
  return { scripts: scripts.length };
}

/**
 * Builds the client for one pretend server address into .build/client-<port>. `mode`: `auto` reuses the last
 * build when no input file changed since, `always` rebuilds, `reuse` never builds.
 */
export async function buildClient({ supabaseUrl, mode = 'auto', log = () => {} }) {
  const port = new URL(supabaseUrl).port;
  const out = path.join(BUILD_ROOT, `client-${port}`);
  const stampFile = path.join(out, '.local-stack-build.json');
  const fingerprint = buildFingerprint(supabaseUrl);
  let stamp = null;
  try {
    stamp = JSON.parse(fs.readFileSync(stampFile, 'utf8'));
  } catch {
    // no earlier build
  }
  if (mode !== 'always' && stamp && (mode === 'reuse' || stamp.fingerprint === fingerprint)) {
    inspectClientBuild(out, supabaseUrl);
    return { dir: out, reused: true, seconds: 0 };
  }
  if (mode === 'reuse') throw new Error(`no client build to reuse in ${out}`);

  const envDir = path.join(BUILD_ROOT, 'vite-env');
  fs.mkdirSync(envDir, { recursive: true });
  if (fs.readdirSync(envDir).length) throw new Error(`${envDir} must stay empty (it is the build's env directory)`);
  // Built next to the final place and swapped in when it is good. Left-overs of a build that was killed go first.
  const next = `${out}.next-${process.pid}`;
  for (const name of fs.readdirSync(BUILD_ROOT)) {
    const stale = new RegExp(`^client-${port}\\.next-(\\d+)$`).exec(name);
    if (stale && !alive(Number(stale[1]))) fs.rmSync(path.join(BUILD_ROOT, name), { recursive: true, force: true });
  }
  const logFile = path.join(BUILD_ROOT, `client-${port}.build.log`);
  const viteBin = path.join(REPO_ROOT, 'node_modules/vite/bin/vite.js');
  const started = Date.now();
  let lastError = '';
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    fs.rmSync(next, { recursive: true, force: true });
    const run = spawnSync(
      process.execPath,
      [viteBin, 'build', '--config', path.join(STACK_DIR, 'vite.local.config.mjs'), '--outDir', next, '--emptyOutDir', '--logLevel', 'warn'],
      {
        cwd: REPO_ROOT,
        env: cleanEnv({ VITE_SUPABASE_URL: supabaseUrl, VITE_SUPABASE_ANON_KEY: DUMMY_KEYS.anon, LOCAL_STACK_ENV_DIR: envDir }),
        encoding: 'utf8',
        timeout: 240_000,
        killSignal: 'SIGKILL',
      },
    );
    fs.writeFileSync(logFile, `${run.stdout || ''}\n${run.stderr || ''}`);
    if (run.status === 0) {
      inspectClientBuild(next, supabaseUrl);
      fs.writeFileSync(path.join(next, '.local-stack-build.json'), JSON.stringify({ fingerprint, supabaseUrl, builtAt: new Date().toISOString() }));
      fs.rmSync(out, { recursive: true, force: true });
      fs.renameSync(next, out);
      return { dir: out, reused: false, seconds: Math.round((Date.now() - started) / 100) / 10 };
    }
    lastError = `${run.stderr || run.stdout || run.error || ''}`.trim().split('\n').slice(-12).join('\n');
    if (attempt < 3) {
      // Other people edit source files while this runs: a file caught half-written builds again in a moment.
      log(`client build attempt ${attempt} did not finish (log: ${logFile}); trying again in 20 s`);
      await sleep(20_000);
    }
  }
  fs.rmSync(next, { recursive: true, force: true });
  throw new Error(`client build did not succeed after 3 attempts:\n${lastError}`);
}

/* ------------------------------------------------------------------ worker */

function resolveWrangler() {
  const local = path.join(REPO_ROOT, 'node_modules/.bin/wrangler');
  if (fs.existsSync(local)) return { cmd: local, prefix: [] };
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (dir && fs.existsSync(path.join(dir, 'wrangler'))) return { cmd: path.join(dir, 'wrangler'), prefix: [] };
  }
  return { cmd: 'npx', prefix: ['--no-install', 'wrangler'] };
}

/** What the Worker is in production, minus everything that points at production (its variables and routes). */
function productionWorkerShape() {
  const cfg = parseJsonc(fs.readFileSync(path.join(REPO_ROOT, 'wrangler.jsonc'), 'utf8'));
  const { directory: _productionDist, ...assetOptions } = cfg.assets || {};
  return {
    compatibility_date: cfg.compatibility_date,
    compatibility_flags: cfg.compatibility_flags || [],
    assetOptions,
    durable_objects: cfg.durable_objects,
    migrations: cfg.migrations,
  };
}

function writeRunFiles({ runDir, ports, supabaseUrl, clientDir, watch, aiFixtureUrl }) {
  fs.mkdirSync(runDir, { recursive: true });
  let main = path.join(REPO_ROOT, 'worker/index.ts');
  if (!watch) {
    // A copy of the Worker's sources taken now: an edit made elsewhere during the run does not restart the Worker.
    const snapshot = path.join(runDir, 'snapshot');
    fs.rmSync(snapshot, { recursive: true, force: true });
    const keep = (src) => !/\.test\.[a-z]+$/.test(src) && path.basename(src) !== '.DS_Store';
    for (const name of ['worker', 'src']) fs.cpSync(path.join(REPO_ROOT, name), path.join(snapshot, name), { recursive: true, filter: keep });
    main = path.join(snapshot, 'worker/index.ts');
  }
  const shape = productionWorkerShape();
  const config = {
    name: 'baeum-receipt-local-stack',
    main,
    compatibility_date: shape.compatibility_date,
    compatibility_flags: shape.compatibility_flags,
    assets: { ...shape.assetOptions, directory: clientDir },
    durable_objects: shape.durable_objects,
    migrations: shape.migrations,
  };
  const configPath = path.join(runDir, 'wrangler.jsonc');
  fs.writeFileSync(configPath, `// Written by scripts/local-stack/stack.mjs for this run. No variables here: see worker.vars.\n${JSON.stringify(config, null, 2)}\n`);
  const vars = workerVars({ supabaseUrl, aiFixtureUrl });
  const varsPath = path.join(runDir, 'worker.vars');
  fs.writeFileSync(
    varsPath,
    `# Written by scripts/local-stack/stack.mjs. Dummy values for the local stack; the Worker gets nothing else.\n${Object.entries(vars)
      .map(([key, value]) => `${key}="${value}"`)
      .join('\n')}\n`,
  );
  return { configPath, varsPath, vars, main, ports };
}

function startWrangler({ runDir, configPath, varsPath, ports }) {
  const wrangler = resolveWrangler();
  const logPath = path.join(runDir, 'wrangler.log');
  fs.writeFileSync(logPath, '');
  const fd = fs.openSync(logPath, 'a');
  const args = [
    ...wrangler.prefix,
    'dev',
    '--local',
    '--config',
    configPath,
    '--env-file',
    varsPath,
    '--ip',
    '127.0.0.1',
    '--port',
    String(ports.worker),
    '--inspector-port',
    String(ports.inspector),
    '--persist-to',
    path.join(runDir, 'state'),
    '--show-interactive-dev-session=false',
  ];
  const child = spawn(wrangler.cmd, args, {
    cwd: runDir,
    env: cleanEnv({
      // wrangler's own settings: nothing of its own goes out either (telemetry, the banner's update check, the
      // download of Cloudflare's sample `request.cf` data), no variable is taken from the process environment,
      // and its Cloudflare login directory is inside the run directory (a local Worker needs no account).
      WRANGLER_SEND_METRICS: 'false',
      WRANGLER_HIDE_BANNER: 'true', // the banner asks the npm registry whether a newer wrangler exists
      CLOUDFLARE_CF_FETCH_ENABLED: 'false',
      CLOUDFLARE_INCLUDE_PROCESS_ENV: 'false',
      CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'true',
      XDG_CONFIG_HOME: path.join(runDir, 'xdg-config'),
    }),
    stdio: ['ignore', fd, fd],
    detached: true, // its own process group, so wrangler and workerd are stopped together
  });
  fs.closeSync(fd);
  return { child, logPath, command: [wrangler.cmd, ...args] };
}

async function stopWrangler(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const family = [child.pid, ...descendantsOf(child.pid)];
  const exited = new Promise((resolve) => child.once('exit', resolve));
  signalGroup(child.pid, 'SIGTERM');
  await Promise.race([exited, sleep(6_000)]);
  for (const pid of family) {
    if (alive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // gone between the check and the kill
      }
    }
  }
  signalGroup(child.pid, 'SIGKILL');
  await Promise.race([exited, sleep(2_000)]);
}

/**
 * A stack that was killed hard leaves wrangler behind. `pids.json` in its run directory names that wrangler and
 * the process that started it; when that process is gone, the wrangler group is stopped. A stack whose owner
 * is still running is never touched.
 */
function stopLeftover(runDir) {
  const pidFile = path.join(runDir, 'pids.json');
  let info = null;
  try {
    info = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  } catch {
    return; // no earlier run, or it stopped cleanly
  }
  if (ownerRuns(info?.owner)) return;
  const row = processTable().find((r) => r.pid === info?.pid);
  if (row && row.command.includes(runDir)) {
    for (const child of descendantsOf(row.pid)) {
      try {
        process.kill(child, 'SIGKILL');
      } catch {
        // gone
      }
    }
    signalGroup(row.pid, 'SIGKILL');
  }
  fs.rmSync(pidFile, { force: true });
}

const stripAnsi = (text) => text.replace(/\u001b\[[0-9;]*m/g, '');

async function waitForWorker({ origin, child, logPath, timeoutMs = 120_000 }) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const exited = child.exitCode !== null || child.signalCode !== null;
    // wrangler prints "[ERROR] Build failed with N errors" and exits when the Worker's sources do not compile.
    const text = stripAnsi(fs.readFileSync(logPath, 'utf8'));
    if (/Build failed|\[ERROR\]/.test(text)) {
      throw Object.assign(new Error(`the Worker did not build:\n${stripAnsi(tail(logPath, 40))}`), { workerBuildFailed: true });
    }
    if (exited) {
      throw new Error(`wrangler stopped before the Worker answered (exit ${child.exitCode ?? child.signalCode}):\n${stripAnsi(tail(logPath))}`);
    }
    try {
      const res = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(2_000) });
      const body = res.ok ? await res.json().catch(() => null) : null;
      if (body?.ok === true && body.service === 'baeum-receipt') return;
    } catch {
      // not listening yet
    }
    await sleep(300);
  }
  throw new Error(`the Worker did not answer on ${origin} within ${timeoutMs / 1000} s:\n${stripAnsi(tail(logPath))}`);
}

/* ------------------------------------------------------------------ isolation */

/**
 * Checks, on the running stack, that the Worker is wired to the pretend server and to nothing else. Throws on the
 * first thing that does not hold; returns what it saw.
 */
export async function proveIsolation(stack) {
  const { origin, supabaseUrl, supabase } = stack;
  const fail = (what) => {
    throw new Error(`isolation check: ${what}`);
  };
  const facts = {};

  // 1. wrangler was given the stack's own variables file and read no other. That file holds exactly the dummy
  //    values of workerVars(), the configuration has no variables of its own, and nothing else that wrangler
  //    would read as variables lies next to them.
  const written = fs.readFileSync(stack.varsPath, 'utf8').split('\n').filter((line) => line && !line.startsWith('#')).sort();
  const intended = Object.entries(workerVars({ supabaseUrl, aiFixtureUrl: stack.aiFixtureUrl })).map(([key, value]) => `${key}="${value}"`).sort();
  if (JSON.stringify(written) !== JSON.stringify(intended)) fail('the variables file is not what the stack wrote');
  if (Object.hasOwn(JSON.parse(fs.readFileSync(stack.configPath, 'utf8').replace(/^\/\/.*\n/, '')), 'vars')) fail('the wrangler configuration carries variables');
  const stray = fs.readdirSync(stack.runDir).filter((name) => name === '.dev.vars' || name.startsWith('.dev.vars.') || name === '.env' || name.startsWith('.env.'));
  if (stray.length) fail(`the run directory holds ${stray.join(', ')}`);
  const log = fs.readFileSync(stack.wranglerLog, 'utf8');
  const envFiles = [...log.matchAll(/Using (?:vars|secrets) defined in (.+)/g)].map((m) => path.resolve(stack.runDir, m[1].trim()));
  if (!envFiles.length) fail('wrangler did not report the variables file it read');
  for (const file of envFiles) if (file !== stack.varsPath) fail(`wrangler read a variables file that is not the stack's own: ${file}`);
  facts.variablesFile = path.relative(REPO_ROOT, stack.varsPath);
  // wrangler lists what the Worker can see ("env.SUPABASE_URL …"): exactly the stack's variables and the two
  // bindings of the configuration, so no other variable (an AI key, a link secret) exists in it.
  const bound = [...new Set([...log.matchAll(/^\s*env\.([A-Z0-9_]+)\b/gm)].map((m) => m[1]))].sort();
  const expected = [...Object.keys(stack.vars), ...stack.bindingNames].sort();
  if (!bound.length) fail('wrangler did not list the Worker\'s bindings in its log');
  if (JSON.stringify(bound) !== JSON.stringify(expected)) {
    fail(`the Worker's bindings are ${bound.join(', ')}; expected exactly ${expected.join(', ')}`);
  }
  facts.workerBindings = bound;

  // 2. The Worker's Supabase address, as its own Content-Security-Policy states it, is the pretend server.
  const page = await fetch(`${origin}/`);
  const csp = page.headers.get('content-security-policy') || '';
  const connect = (/connect-src ([^;]+)/.exec(csp)?.[1] || '').trim().split(/\s+/);
  const allowed = ["'self'", supabaseUrl, supabaseUrl.replace(/^http/, 'ws'), origin.replace(/^http/, 'ws')];
  for (const source of connect) if (!allowed.includes(source)) fail(`the Worker allows connections to ${source}`);
  if (!connect.includes(supabaseUrl)) fail('the Worker does not name the pretend Supabase in its Content-Security-Policy');
  facts.connectSrc = connect;

  // 3. Its keys are the dummy keys: a sign-in check (anon key) and a database call (service role key) both
  //    arrive at the pretend server and are accepted there, and it holds no AI key.
  const before = supabase.requests.length;
  const master = supabase.auth.createSession(stack.users.master.id);
  const health = await (await fetch(`${origin}/api/health`, { headers: { Authorization: `Bearer ${master.access_token}` } })).json();
  if (health.env !== 'local-stack') fail(`the Worker says its environment is ${JSON.stringify(health.env)}`);
  const b = health.bindings || {};
  if (b.supabase !== true || b.encryptionSecret !== true) fail('the Worker is missing its local Supabase settings');
  if (b.tier1Claude !== false || b.tier2Vertex !== false) fail('the Worker holds an AI provider key');
  const status = await fetch(`${origin}/api/ai/status`, { headers: { Authorization: `Bearer ${master.access_token}` } });
  if (!status.ok) fail(`/api/ai/status answered ${status.status}`);
  supabase.auth.signOut(master.access_token, 'local');
  const seen = supabase.requests.slice(before);
  if (!seen.some((r) => r.caller === 'worker' && r.path.startsWith('/auth/v1/user') && r.status === 200)) fail('the Worker did not check the session at the pretend server');
  if (!seen.some((r) => r.caller === 'worker' && r.role === 'service' && r.status < 300)) fail('the Worker did not reach the pretend database with the dummy service key');
  if (supabase.refused.length) fail(`${supabase.refused.length} request(s) carried a key the pretend server did not issue`);
  facts.health = { env: health.env, ...b };
  facts.pretendRequests = seen.length;
  return facts;
}

/* ------------------------------------------------------------------ start / stop */

const running = new Set();
let guardsInstalled = false;

/** In every slot: stop what a stack that was killed hard left running. */
function sweepDeadStacks() {
  for (const ports of PORT_SLOTS) stopLeftover(path.join(BUILD_ROOT, `run-${ports.worker}`));
}

/** Slots this process holds (also while a stack is still starting). */
const heldSlots = new Set();

/**
 * Takes a slot for this process, or says why not. The slot's `owner.lock` names its owner (process number and
 * start time). A free slot is taken by creating the file exclusively, so two stacks starting at the same moment
 * cannot both get it. A lock whose owner is gone is replaced in one step (rename) and read back a moment later:
 * of several stacks replacing it at once, only the last one finds its own name there. Then the three ports must
 * really be free.
 */
async function claimSlot(index) {
  const ports = PORT_SLOTS[index];
  const runDir = path.join(BUILD_ROOT, `run-${ports.worker}`);
  fs.mkdirSync(runDir, { recursive: true });
  const lock = path.join(runDir, 'owner.lock');
  const me = self();
  if (heldSlots.has(index)) return { why: 'in use by this process' };
  try {
    fs.writeFileSync(lock, JSON.stringify(me), { flag: 'wx' });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const owner = readOwner(lock);
    if (!sameOwner(owner, me) && ownerRuns(owner)) return { why: `in use by process ${owner.pid}` };
    const mine = `${lock}.${me.pid}`;
    fs.writeFileSync(mine, JSON.stringify(me));
    const still = readOwner(lock);
    if (JSON.stringify(still) !== JSON.stringify(owner)) {
      fs.rmSync(mine, { force: true });
      return { why: 'taken by another stack a moment ago' };
    }
    fs.renameSync(mine, lock);
    await sleep(150 + Math.floor(Math.random() * 100));
    if (!sameOwner(readOwner(lock), me)) return { why: 'taken by another stack a moment ago' };
  }
  heldSlots.add(index);
  stopLeftover(runDir);
  for (const [name, port] of Object.entries(ports)) {
    if (await portBusy(port)) {
      releaseSlot(index, lock);
      return { why: `port ${port} (${name}) is taken by another program` };
    }
  }
  return { index, ports, runDir, lock };
}

function releaseSlot(index, lock) {
  heldSlots.delete(index);
  if (sameOwner(readOwner(lock), self())) fs.rmSync(lock, { force: true });
}

function installGuards() {
  if (guardsInstalled) return;
  guardsInstalled = true;
  // Last resort when the process ends without stop(): kill each wrangler group synchronously.
  process.on('exit', () => {
    for (const stack of running) if (stack.wrangler?.pid) signalGroup(stack.wrangler.pid, 'SIGKILL');
  });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      Promise.allSettled([...running].map((stack) => stack.stop())).finally(() => process.exit(signal === 'SIGINT' ? 130 : 143));
    });
  }
}

/**
 * Starts the whole stack and returns it. Options:
 *   slot     0–2: which ports to use (default: the first slot whose three ports are free)
 *   build    'auto' (default) | 'always' | 'reuse': see buildClient
 *   watch    false (default): the Worker runs from a copy of the sources taken at start.
 *            true: it runs from worker/ itself and wrangler restarts it when a source file changes.
 *   waitForSlotMs  how long to wait for a slot when all are in use (default 3 minutes; 0 = fail at once)
 *   log      called with one-line progress messages
 */
export async function startStack({ slot, build = 'auto', aiFixtureUrl, watch = false, waitForSlotMs = 180_000, log = () => {} } = {}) {
  installGuards();
  if (slot !== undefined && !PORT_SLOTS[slot]) throw new Error(`slot must be 0, 1 or 2 (got ${slot})`);
  sweepDeadStacks();
  let claim = null;
  let refusals = [];
  const deadline = Date.now() + waitForSlotMs;
  for (let round = 0; !claim; round += 1) {
    refusals = [];
    for (const index of slot !== undefined ? [slot] : PORT_SLOTS.keys()) {
      const tried = await claimSlot(index);
      if (tried.lock) {
        claim = tried;
        break;
      }
      refusals.push(`slot ${index}: ${tried.why}`);
    }
    if (claim || Date.now() >= deadline) break;
    if (round === 0) log(`no free slot yet (${refusals.join('; ')}); waiting up to ${Math.round(waitForSlotMs / 1000)} s for one`);
    await sleep(2_000);
  }
  if (!claim) {
    throw new Error(`no free slot for a local stack (${refusals.join('; ')}). Stop the other stack first; see scripts/local-stack/README.md.`);
  }
  const { index: chosen, ports, runDir, lock } = claim;
  const origin = `http://127.0.0.1:${ports.worker}`;
  const supabaseUrl = `http://127.0.0.1:${ports.supabase}`;
  const supabase = createPretendSupabase({ port: ports.supabase });
  const users = Object.fromEntries(Object.entries(USERS).map(([key, spec]) => [key, supabase.addUser(spec)]));

  let wrangler = null;
  let listening = false;
  const stack = {
    slot: chosen,
    aiFixtureUrl,
    ports,
    origin,
    supabaseUrl,
    runDir,
    keys: DUMMY_KEYS,
    supabase,
    users,
    watch,
    stopped: false,
    get wrangler() {
      return wrangler?.child;
    },
    /** How many times wrangler restarted the Worker after the first start (only with `watch: true`). */
    workerReloads() {
      return (fs.readFileSync(stack.wranglerLog, 'utf8').match(/Reloading local server/g) || []).length;
    },
    /** Stops wrangler (and workerd under it) and the pretend server, and gives the slot back. Safe to call twice. */
    async stop() {
      if (stack.stopped) return;
      stack.stopped = true;
      await stopWrangler(wrangler?.child);
      running.delete(stack);
      if (listening) await supabase.close();
      fs.rmSync(path.join(runDir, 'pids.json'), { force: true });
      releaseSlot(chosen, lock);
    },
  };

  try {
    const client = await buildClient({ supabaseUrl, mode: build, log });
    log(client.reused ? 'client build reused (no input file changed)' : `client built in ${client.seconds} s`);
    Object.assign(stack, { clientDir: client.dir, clientBuild: { reused: client.reused, seconds: client.seconds } });
    await supabase.listen();
    listening = true;

    for (let attempt = 1; ; attempt += 1) {
      const files = writeRunFiles({ runDir, ports, supabaseUrl, clientDir: client.dir, watch, aiFixtureUrl });
      Object.assign(stack, { configPath: files.configPath, varsPath: files.varsPath, vars: files.vars, workerMain: files.main });
      stack.bindingNames = ['ASSETS', ...(productionWorkerShape().durable_objects?.bindings || []).map((bind) => bind.name)];
      fs.rmSync(path.join(runDir, 'state'), { recursive: true, force: true }); // rooms start empty, like the pretend database
      wrangler = startWrangler({ runDir, configPath: files.configPath, varsPath: files.varsPath, ports });
      stack.wranglerLog = wrangler.logPath;
      stack.wranglerCommand = wrangler.command;
      running.add(stack);
      fs.writeFileSync(path.join(runDir, 'pids.json'), JSON.stringify({ pid: wrangler.child.pid, owner: self(), startedAt: new Date().toISOString() }));
      try {
        await waitForWorker({ origin, child: wrangler.child, logPath: wrangler.logPath });
        break;
      } catch (err) {
        await stopWrangler(wrangler.child);
        if (!err.workerBuildFailed || attempt >= 3) throw err;
        log(`the Worker did not build on attempt ${attempt} (a source file may be half-edited); trying again in 20 s`);
        await sleep(20_000);
      }
    }
    log(`Worker ${origin}, pretend Supabase ${supabaseUrl}`);
    stack.isolation = await proveIsolation(stack);
    return stack;
  } catch (err) {
    await stack.stop();
    throw err;
  }
}

export async function stopStack(stack) {
  await stack?.stop();
}

/** For checks of this file's own parts. */
export const __test = { parseJsonc, portBusy, startWrangler, stopWrangler, waitForWorker };

/* ------------------------------------------------------------------ by hand */

async function cli() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('node scripts/local-stack/stack.mjs [--watch] [--rebuild] [--slot=0|1|2] [--no-case]');
    process.exit(0);
  }
  const slotArg = args.find((a) => a.startsWith('--slot='));
  const stack = await startStack({
    slot: slotArg ? Number(slotArg.slice(7)) : undefined,
    build: args.includes('--rebuild') ? 'always' : 'auto',
    watch: args.includes('--watch'),
    log: (line) => console.log(`  ${line}`),
  });
  let seeded = null;
  if (!args.includes('--no-case')) {
    [seeded] = stack.supabase.seed('cases', caseRow({ teacherId: stack.users.teacher.id }));
  }
  console.log(`
배움잇다 로컬 스택이 켜졌습니다. 운영 서버와 운영 데이터에는 닿지 않습니다.
  앱                ${stack.origin}
  가짜 Supabase      ${stack.supabaseUrl}   (받은 요청 기록: ${stack.supabaseUrl}/__local/log)
  로그인             「Google 로그인」을 누르고 ${stack.users.teacher.email} 을 고르세요.
  넣어 둔 사례        ${seeded ? `"${seeded.title}" (${seeded.student_label}) — 사례 탭 › 「이어서 보기」` : '없음'}
  Worker 로그        ${path.relative(process.cwd(), stack.wranglerLog)}
  Worker 소스        ${stack.watch ? 'worker/ (파일을 고치면 다시 시작합니다)' : '시작할 때 복사해 둔 사본 (--watch 로 켜면 고칠 때마다 다시 시작)'}
Ctrl-C 로 모두 끕니다.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cli().catch((err) => {
    console.error(err?.stack || String(err));
    process.exit(1);
  });
}
