/**
 * Network-free capability detection for the Mac mini local worker:
 *   text      — `claude --version` succeeds -> returns configured author model name
 *   styleRef  — canonical Korean textbook style reference (`assets/g3A_11i.png`) exists and is a valid PNG
 *   image     — GPT Image 2 Codex OAuth bridge passes `--check-auth --no-refresh`, `magick` is installed, and `styleRef` exists
 *
 * Also builds sanitized child environments (PATH, CLAUDE_CONFIG_DIR, CODEX_HOME) and resolves the Codex host model.
 */
import { existsSync, openSync, readFileSync, readSync, closeSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_STYLE_REF, TOOL_DIR } from './config.mjs';
import { checkImageBridge } from './image.mjs';
import { childEnvironment } from './runner.mjs';

const USER_HOME = (() => {
  try { return os.userInfo().homedir || os.homedir(); } catch { return os.homedir(); }
})();

export const IMAGE_BRIDGE_CANDIDATES = Object.freeze([...new Set([
  path.join(TOOL_DIR, 'bridge', 'gptimage2_codex.py'),
  path.join(os.homedir(), '.agents', 'skills', 'gpt-image-2', 'scripts', 'gptimage2_codex.py'),
  path.join(USER_HOME, '.agents', 'skills', 'gpt-image-2', 'scripts', 'gptimage2_codex.py'),
  path.join(os.homedir(), '.claude', 'skills', 'gpt-image-2-codex', 'scripts', 'gptimage2_codex.py'),
  path.join(USER_HOME, '.claude', 'skills', 'gpt-image-2-codex', 'scripts', 'gptimage2_codex.py'),
  path.join(USER_HOME, 'claude-harness-backups', 'latest', 'skills-dereferenced', 'gpt-image-2-codex', 'scripts', 'gptimage2_codex.py'),
])]);

/** Reads top-level `model = "..."` from `<codexHome>/config.toml` so retired default host models don't break GPT Image 2. */
export function codexConfiguredModel(codexHome) {
  try {
    const text = readFileSync(path.join(codexHome || path.join(os.homedir(), '.codex'), 'config.toml'), 'utf8');
    for (const line of text.split('\n')) {
      if (/^\s*\[/.test(line)) break;
      const match = /^\s*model\s*=\s*"([A-Za-z0-9._-]{1,60})"\s*(?:#.*)?$/.exec(line);
      if (match) return match[1];
    }
  } catch { /* let bridge use its own fallback */ }
  return '';
}

/** Verifies the style reference image exists and starts with a valid PNG signature. */
export function checkStyleRef(styleRefPath) {
  if (!styleRefPath || !existsSync(styleRefPath)) return { ok: false, bytes: 0, code: 'missing' };
  try {
    const stat = statSync(styleRefPath);
    if (!stat.isFile() || stat.size < 64) return { ok: false, bytes: stat.size, code: 'invalid-size' };
    const header = Buffer.alloc(8);
    const fd = openSync(styleRefPath, 'r');
    try { readSync(fd, header, 0, 8, 0); } finally { closeSync(fd); }
    const isPng = header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47
      && header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a;
    return isPng ? { ok: true, bytes: stat.size, code: 'ok' } : { ok: false, bytes: stat.size, code: 'not-png' };
  } catch {
    return { ok: false, bytes: 0, code: 'unreadable' };
  }
}

/** Attaches childEnv, claudeEnv, signal, resolved image bridge/styleRef/hostModel to a resolved config. */
export function withRuntime(cfg, { signal } = {}) {
  const childEnv = childEnvironment({ pathValue: cfg.path });
  const claudeEnv = {
    ...childEnv,
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    NO_COLOR: '1',
    ...(cfg.claudeConfigDir ? { CLAUDE_CONFIG_DIR: cfg.claudeConfigDir } : {}),
  };
  const image = { ...cfg.image };
  if (!image.styleRef) image.styleRef = DEFAULT_STYLE_REF;
  if (image.enabled && !image.bridge) {
    image.bridge = IMAGE_BRIDGE_CANDIDATES.find(candidate => existsSync(candidate)) ?? '';
  }
  image.resolvedHostModel = image.hostModel === 'auto' ? codexConfiguredModel(image.codexHome) : image.hostModel;
  return { ...cfg, image, childEnv, claudeEnv, signal };
}

async function probe(run, cfg, command, args, { env = cfg.childEnv, timeoutMs = 15_000 } = {}) {
  try {
    const result = await run(command, args, { env, timeoutMs, maxOutputBytes: 200_000, signal: cfg.signal });
    return { ok: result.code === 0 && !result.timedOut, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') };
  } catch {
    return { ok: false, stdout: '', stderr: '' };
  }
}

/** Network-free check of claude, magick, styleRef (`g3A_11i.png`), and Codex GPT Image 2 auth. */
export async function detectCapabilities(run, cfg) {
  const [claude, magick, bridge] = await Promise.all([
    probe(run, cfg, cfg.claudeBin, ['--version'], { env: cfg.claudeEnv }),
    probe(run, cfg, cfg.magickBin, ['-version']),
    checkImageBridge(run, cfg),
  ]);
  const styleRefCheck = checkStyleRef(cfg.image.styleRef);
  const claudeCredsDir = cfg.claudeConfigDir || path.join(os.homedir(), '.claude');
  const claudeConfigExists = existsSync(claudeCredsDir);

  const detail = {
    claude: claude.ok,
    claudeVersion: claude.ok ? (/\d+\.\d+\.\d+/.exec(claude.stdout)?.[0] ?? 'unknown') : null,
    claudeConfigDirExists: claudeConfigExists,
    magick: magick.ok,
    magickVersion: magick.ok ? (/ImageMagick\s+[\d.-]+/.exec(magick.stdout)?.[0] ?? 'unknown') : null,
    styleRef: styleRefCheck.ok,
    styleRefCode: styleRefCheck.code,
    styleRefPath: cfg.image.styleRef || '(없음)',
    styleRefBytes: styleRefCheck.bytes,
    imageBridge: bridge.code,
    imageBridgePath: cfg.image.bridge || '(없음)',
    hostModel: cfg.image.resolvedHostModel || '(bridge default)',
  };

  return {
    text: claude.ok ? cfg.models.author : '',
    image: Boolean(bridge.ok && magick.ok && styleRefCheck.ok),
    styleRef: styleRefCheck.ok,
    detail,
  };
}
