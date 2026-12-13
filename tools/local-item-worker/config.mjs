/**
 * Configuration loader for 배움잇다 (`baeum-receipt`) Mac mini local item worker.
 *
 * Runtime folder (outside every git repository, mode 0700):
 *   ~/Library/Application Support/baeum-local-item-worker/
 *     config.json      plain settings (endpoint, workerId, models, claudeConfigDir, image, timeouts)
 *     worker-secret    shared secret sent via X-Baeum-Local-Worker-Key (owner-only 0600, outside git)
 *
 * Security invariants:
 *   - NEVER holds a Supabase service_role key or any database credential (refused on sight).
 *   - Every setting can be overridden by BAEUM_LIW_* env vars (plus CLAUDE_CONFIG_DIR / CODEX_HOME fallback).
 *   - Error messages never echo secrets or keys.
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WIRE } from './validate.mjs';

export const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
export const VERSION = 'baeum-local-item-worker/0.1.0';
const USER_HOME = (() => {
  try { return os.userInfo().homedir || os.homedir(); } catch { return os.homedir(); }
})();
export const DEFAULT_RUNTIME = path.join(USER_HOME, 'Library', 'Application Support', 'baeum-local-item-worker');
export const DEFAULT_STYLE_REF = path.join(TOOL_DIR, 'assets', 'g3A_11i.png');
export const CONFIG_NAME = 'config.json';
export const SECRET_NAME = 'worker-secret';
export const DEFAULT_PATH = [...new Set([
  path.join(os.homedir(), '.local', 'bin'),
  path.join(USER_HOME, '.local', 'bin'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
])].join(':');

export const MODEL_ID = /^claude-[a-z0-9][a-z0-9.-]{2,60}$/;
const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const REMOTE_ENDPOINT = /^https:\/\/[A-Za-z0-9.-]+(?::\d{2,5})?\/api\/local-worker\/?$/;
const LOCAL_ENDPOINT = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{2,5})?\/[A-Za-z0-9/_-]*$/;
const WORKER_SECRET_RE = /^[A-Za-z0-9._~+/=-]{32,256}$/;

export class ConfigError extends Error {
  constructor(message) { super(message); this.name = 'ConfigError'; }
}
const fail = message => { throw new ConfigError(message); };

export const DEFAULTS = Object.freeze({
  schemaVersion: 1,
  enabled: true,
  endpoint: '',
  workerId: '',
  secretFile: '',
  /** 3-second polling claims jobs well within Cloudflare Worker's 15-second fallback window. */
  pollMs: 3000,
  heartbeatMs: 30_000,
  leaseSeconds: 300,
  models: Object.freeze({
    author: 'claude-opus-5-5',
    verify: 'claude-opus-5-5',
    review: 'claude-opus-5-5',
    figure: 'claude-opus-5-5',
    fallback: 'claude-sonnet-5-5',
  }),
  effort: Object.freeze({
    author: 'medium',
    verify: 'medium',
    review: 'medium',
    figure: 'medium',
  }),
  claudeBin: 'claude',
  claudeConfigDir: '',
  magickBin: 'magick',
  path: DEFAULT_PATH,
  image: Object.freeze({
    enabled: true,
    python: '/usr/bin/python3',
    bridge: '',
    styleRef: DEFAULT_STYLE_REF,
    codexHome: '',
    hostModel: 'auto',
    quality: 'medium',
    aspect: 'landscape',
    maxWidth: 900,
    marginPx: 16,
    maxBytes: 350_000,
    cooldownMs: 30 * 60_000,
  }),
  timeoutsMs: Object.freeze({
    author: 170_000,
    verify: 100_000,
    judge: 50_000,
    review: 65_000,
    image: 150_000,
    raster: 30_000,
    http: 20_000,
    upload: 30_000,
    finish: 30_000,
  }),
  budget: Object.freeze({
    safetyMs: 20_000,
    authorMinMs: 65_000,
    verifyMinMs: 35_000,
    imageMinMs: 65_000,
    reviewMinMs: 25_000,
  }),
  maxAuthorAttempts: 2,
  maxIllustrationAttempts: 2,
});
const TOP_KEYS = Object.keys(DEFAULTS);

/** Environment variable overrides (`BAEUM_LIW_*` → [dotted path, type]). */
const ENV = Object.freeze({
  BAEUM_LIW_ENABLED: ['enabled', 'bool'],
  BAEUM_LIW_ENDPOINT: ['endpoint', 'string'],
  BAEUM_LIW_WORKER_ID: ['workerId', 'string'],
  BAEUM_LIW_SECRET_FILE: ['secretFile', 'string'],
  BAEUM_LIW_POLL_MS: ['pollMs', 'int'],
  BAEUM_LIW_HEARTBEAT_MS: ['heartbeatMs', 'int'],
  BAEUM_LIW_LEASE_SECONDS: ['leaseSeconds', 'int'],
  BAEUM_LIW_AUTHOR_MODEL: ['models.author', 'string'],
  BAEUM_LIW_VERIFY_MODEL: ['models.verify', 'string'],
  BAEUM_LIW_REVIEW_MODEL: ['models.review', 'string'],
  BAEUM_LIW_FIGURE_MODEL: ['models.figure', 'string'],
  BAEUM_LIW_FALLBACK_MODEL: ['models.fallback', 'string'],
  BAEUM_LIW_AUTHOR_EFFORT: ['effort.author', 'string'],
  BAEUM_LIW_VERIFY_EFFORT: ['effort.verify', 'string'],
  BAEUM_LIW_REVIEW_EFFORT: ['effort.review', 'string'],
  BAEUM_LIW_FIGURE_EFFORT: ['effort.figure', 'string'],
  BAEUM_LIW_CLAUDE_BIN: ['claudeBin', 'string'],
  BAEUM_LIW_CLAUDE_CONFIG_DIR: ['claudeConfigDir', 'string'],
  BAEUM_LIW_MAGICK: ['magickBin', 'string'],
  BAEUM_LIW_PATH: ['path', 'string'],
  BAEUM_LIW_IMAGE_ENABLED: ['image.enabled', 'bool'],
  BAEUM_LIW_IMAGE_PYTHON: ['image.python', 'string'],
  BAEUM_LIW_IMAGE_BRIDGE: ['image.bridge', 'string'],
  BAEUM_LIW_STYLE_REF: ['image.styleRef', 'string'],
  BAEUM_LIW_CODEX_HOME: ['image.codexHome', 'string'],
  BAEUM_LIW_IMAGE_QUALITY: ['image.quality', 'string'],
  BAEUM_LIW_IMAGE_ASPECT: ['image.aspect', 'string'],
  BAEUM_LIW_IMAGE_HOST_MODEL: ['image.hostModel', 'string'],
  BAEUM_LIW_TIMEOUT_AUTHOR_MS: ['timeoutsMs.author', 'int'],
  BAEUM_LIW_TIMEOUT_VERIFY_MS: ['timeoutsMs.verify', 'int'],
  BAEUM_LIW_TIMEOUT_REVIEW_MS: ['timeoutsMs.review', 'int'],
  BAEUM_LIW_TIMEOUT_IMAGE_MS: ['timeoutsMs.image', 'int'],
  BAEUM_LIW_TIMEOUT_HTTP_MS: ['timeoutsMs.http', 'int'],
});

export function assertPrivateFile(file, { maxBytes = 16 * 1024, label = '비공개 파일', mask = 0o077, modeText = '0600' } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) fail(`${label}은 절대 경로여야 합니다.`);
  let info;
  try { info = lstatSync(file); } catch { fail(`${label}을 찾을 수 없습니다.`); }
  if (info.isSymbolicLink() || !info.isFile()) fail(`${label}은 심볼릭 링크가 아닌 일반 파일이어야 합니다.`);
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) fail(`${label}의 소유자가 현재 사용자가 아닙니다.`);
  if (info.mode & mask) fail(`${label}은 소유자만 읽고 쓸 수 있어야 합니다 (${modeText}).`);
  if (info.size > maxBytes) fail(`${label} 크기를 확인하세요.`);
}

export function enclosingGitRoot(dir) {
  let current = path.resolve(dir);
  for (;;) {
    if (existsSync(path.join(current, '.git'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function looksLikeSupabaseKey(value) {
  const key = String(value ?? '').trim();
  if (/^sb_(?:secret|publishable)_/i.test(key) || /service[_-]?role/i.test(key)) return true;
  if (/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(key)) return true;
  return false;
}

/** Reads `worker-secret` (one line or `{"worker_secret": "..."}`). Must be 0600, outside git, never a Supabase key. */
export function readWorkerSecret(file) {
  assertPrivateFile(file, { label: '작업기 비밀값 파일', maxBytes: 4096 });
  if (enclosingGitRoot(path.dirname(realpathSync(file)))) {
    fail('작업기 비밀값 파일은 Git 작업 트리 밖에 두세요.');
  }
  let text;
  try { text = readFileSync(file, 'utf8').trim(); } catch { fail('작업기 비밀값 파일을 읽지 못했습니다.'); }
  let secret = text;
  if (text.startsWith('{')) {
    let value;
    try { value = JSON.parse(text); } catch { fail('작업기 비밀값 파일의 JSON 형식을 확인하세요.'); }
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => k !== 'worker_secret')) {
      fail('작업기 비밀값 파일에는 worker_secret 하나만 둡니다.');
    }
    secret = String(value.worker_secret ?? '');
  }
  if (looksLikeSupabaseKey(secret)) {
    fail('작업기 비밀값 파일에 Supabase 키가 들어 있습니다. BAEUM_LOCAL_WORKER_SECRET 값만 넣고 해당 키는 폐기하세요.');
  }
  if (!WORKER_SECRET_RE.test(secret)) fail('작업기 비밀값은 32자 이상의 무작위 값이어야 합니다.');
  return secret;
}

function setPath(target, dotted, value) {
  const keys = dotted.split('.');
  let node = target;
  for (const key of keys.slice(0, -1)) node = node[key];
  node[keys.at(-1)] = value;
}

function coerce(kind, raw, name) {
  if (kind === 'bool') {
    if (/^(?:1|true|yes|on)$/i.test(raw)) return true;
    if (/^(?:0|false|no|off)$/i.test(raw)) return false;
    fail(`${name} 은 true 또는 false 여야 합니다.`);
  }
  if (kind === 'int') {
    if (!/^\d{1,9}$/.test(raw)) fail(`${name} 은 정수여야 합니다.`);
    return Number(raw);
  }
  return raw;
}

function mergeSection(base, value, label) {
  if (value === undefined) return { ...base };
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} 설정은 객체여야 합니다.`);
  const unknown = Object.keys(value).find(name => !(name in base));
  if (unknown) fail(`${label} 설정에 알 수 없는 항목이 있습니다.`);
  return { ...base, ...value };
}

export function resolveConfig(fileValue = {}, env = process.env) {
  if (!fileValue || typeof fileValue !== 'object' || Array.isArray(fileValue)) {
    fail('작업기 설정 파일의 JSON 형식을 확인하세요.');
  }
  const forbidden = Object.keys(fileValue).find(name => /service[_-]?role|secret[_-]?key|serviceRoleKey|supabase/i.test(name));
  if (forbidden) {
    fail('작업기 설정에 Supabase 키 항목이 있습니다. 작업기는 데이터베이스 키를 보유하지 않습니다.');
  }
  const unknown = Object.keys(fileValue).find(name => !TOP_KEYS.includes(name));
  if (unknown) fail('작업기 설정에 알 수 없는 항목이 있습니다.');
  if (fileValue.schemaVersion !== undefined && fileValue.schemaVersion !== 1) {
    fail('지원하지 않는 작업기 설정 버전입니다.');
  }
  const cfg = { ...DEFAULTS, ...fileValue };
  for (const section of ['models', 'effort', 'image', 'timeoutsMs', 'budget']) {
    cfg[section] = mergeSection(DEFAULTS[section], fileValue[section], section);
  }
  for (const [name, [dotted, kind]] of Object.entries(ENV)) {
    const raw = env[name];
    if (raw !== undefined && raw !== '') setPath(cfg, dotted, coerce(kind, String(raw), name));
  }
  // Honor shell CLAUDE_CONFIG_DIR / CODEX_HOME if not explicitly set in config.json or BAEUM_LIW_*
  if (!cfg.claudeConfigDir && typeof env.CLAUDE_CONFIG_DIR === 'string' && path.isAbsolute(env.CLAUDE_CONFIG_DIR)) {
    cfg.claudeConfigDir = env.CLAUDE_CONFIG_DIR;
  }
  if (!cfg.image.codexHome && typeof env.CODEX_HOME === 'string' && path.isAbsolute(env.CODEX_HOME)) {
    cfg.image.codexHome = env.CODEX_HOME;
  }
  if (typeof cfg.endpoint === 'string') cfg.endpoint = cfg.endpoint.replace(/\/+$/, '');
  return cfg;
}

export function validateConfig(cfg, { network = true } = {}) {
  if (typeof cfg.enabled !== 'boolean') fail('enabled 는 참 또는 거짓이어야 합니다.');
  for (const [role, model] of Object.entries(cfg.models)) {
    if (!MODEL_ID.test(String(model))) fail(`models.${role} 모델 이름을 확인하세요(claude-…).`);
  }
  for (const [role, effort] of Object.entries(cfg.effort)) {
    if (!EFFORTS.includes(effort)) fail(`effort.${role} 는 ${EFFORTS.join('/')} 중 하나여야 합니다.`);
  }
  for (const [name, value] of Object.entries(cfg.timeoutsMs)) {
    if (!Number.isInteger(value) || value < 1000 || value > 600_000) fail(`timeoutsMs.${name} 는 1000~600000 사이 정수여야 합니다.`);
  }
  for (const [name, value] of Object.entries(cfg.budget)) {
    if (!Number.isInteger(value) || value < 0 || value > 400_000) fail(`budget.${name} 값을 확인하세요.`);
  }
  if (!Number.isInteger(cfg.pollMs) || cfg.pollMs < 1000 || cfg.pollMs > 60_000) fail('pollMs 는 1000~60000 사이 정수여야 합니다.');
  if (!Number.isInteger(cfg.heartbeatMs) || cfg.heartbeatMs < 5000 || cfg.heartbeatMs > 120_000) fail('heartbeatMs 는 5000~120000 사이 정수여야 합니다.');
  if (!Number.isInteger(cfg.leaseSeconds) || cfg.leaseSeconds < 60 || cfg.leaseSeconds > 900) fail('leaseSeconds 는 60~900 사이 정수여야 합니다.');
  if (![1, 2].includes(cfg.maxAuthorAttempts) || ![1, 2].includes(cfg.maxIllustrationAttempts)) {
    fail('maxAuthorAttempts·maxIllustrationAttempts 는 1 또는 2 여야 합니다.');
  }
  if (typeof cfg.claudeBin !== 'string' || !cfg.claudeBin || /[\n\r\0]/.test(cfg.claudeBin)) fail('claudeBin 을 확인하세요.');
  if (typeof cfg.magickBin !== 'string' || !cfg.magickBin || /[\n\r\0]/.test(cfg.magickBin)) fail('magickBin 을 확인하세요.');
  for (const [label, value] of [
    ['claudeConfigDir', cfg.claudeConfigDir],
    ['image.codexHome', cfg.image.codexHome],
    ['image.bridge', cfg.image.bridge],
    ['image.styleRef', cfg.image.styleRef],
  ]) {
    if (value && (typeof value !== 'string' || !path.isAbsolute(value))) fail(`${label} 은 절대 경로여야 합니다.`);
  }
  if (typeof cfg.image.enabled !== 'boolean') fail('image.enabled 는 참 또는 거짓이어야 합니다.');
  if (typeof cfg.image.hostModel !== 'string' || !/^(?:|auto|[A-Za-z0-9._-]{1,60})$/.test(cfg.image.hostModel)) {
    fail('image.hostModel 은 auto, 빈 값, 또는 모델 이름이어야 합니다.');
  }
  if (!['low', 'medium', 'high'].includes(cfg.image.quality) || !['square', 'landscape', 'portrait'].includes(cfg.image.aspect)) {
    fail('image.quality·image.aspect 값을 확인하세요.');
  }
  if (!Number.isInteger(cfg.image.maxWidth) || cfg.image.maxWidth < 200 || cfg.image.maxWidth > 1600) {
    fail('image.maxWidth 값을 확인하세요.');
  }
  if (!Number.isInteger(cfg.image.maxBytes) || cfg.image.maxBytes < 50_000 || cfg.image.maxBytes > 2_000_000) {
    fail('image.maxBytes 값을 확인하세요.');
  }
  if (typeof cfg.path !== 'string' || !cfg.path || /[\n\r\0]/.test(cfg.path)) fail('path 를 확인하세요.');
  if (network) {
    if (!REMOTE_ENDPOINT.test(String(cfg.endpoint)) && !LOCAL_ENDPOINT.test(String(cfg.endpoint))) {
      fail('endpoint 는 https://<도메인>/api/local-worker 또는 http://127.0.0.1:<포트>/api/local-worker 모양이어야 합니다.');
    }
    if (!WIRE.workerId.test(String(cfg.workerId))) fail('workerId 는 영문·숫자·._- 1~60자여야 합니다.');
    if (typeof cfg.secretFile !== 'string' || !path.isAbsolute(cfg.secretFile)) fail('secretFile 은 절대 경로여야 합니다.');
  }
  return cfg;
}

export function loadConfig({ runtime = process.env.BAEUM_LIW_RUNTIME || DEFAULT_RUNTIME, env = process.env, network = true } = {}) {
  const configPath = env.BAEUM_LIW_CONFIG || path.join(runtime, CONFIG_NAME);
  let fileValue = {};
  if (existsSync(configPath)) {
    assertPrivateFile(configPath, { label: '작업기 설정 파일', maxBytes: 64 * 1024, mask: 0o022, modeText: '0600 또는 0644' });
    try { fileValue = JSON.parse(readFileSync(configPath, 'utf8')); } catch { fail('작업기 설정 파일의 JSON 형식을 확인하세요.'); }
  } else if (network && !env.BAEUM_LIW_ENDPOINT) {
    fail('작업기 설정 파일이 없습니다. README 의 설정 절을 따라 config.json 을 만드세요.');
  }
  const cfg = resolveConfig(fileValue, env);
  if (network && !cfg.secretFile) cfg.secretFile = path.join(runtime, SECRET_NAME);
  validateConfig(cfg, { network });
  const secret = network ? readWorkerSecret(cfg.secretFile) : null;
  return { runtime, configPath, config: cfg, secret };
}
