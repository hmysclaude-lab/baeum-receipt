/**
 * Local illustration generation (GPT Image 2 via Codex CLI OAuth bridge + g3A_11i.png style reference)
 * and ImageMagick post-processing (monochrome Gray cleanup, trim, border, WebP compression, review.png, dimensions).
 */
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const BRIDGE_WRAPPER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bridge', 'run_bridge.py');

export class FigureError extends Error {
  constructor(code, detail = '') {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'FigureError';
    this.code = code;
    this.detail = detail;
  }
}

/** Classifies bridge JSON stderr/stdout into safe fixed codes (never logs raw text). */
export function classifyBridgeError(text) {
  const value = String(text ?? '');
  if (/usage limit|rate limit|rate_limit|too many requests|quota|HTTP 429|limit reached|usage_limit|insufficient/i.test(value)) return 'image-limit';
  if (/model_not_found|is not supported when using Codex/i.test(value)) return 'image-model';
  if (/auth not found|codex login|expired|HTTP 401|HTTP 403|permissive|token/i.test(value)) return 'image-auth';
  if (/Could not reach|timed out|HTTP 5\d\d|no image result/i.test(value)) return 'image-unavailable';
  return 'image-failed';
}

function bridgeEnv(cfg) {
  return { ...cfg.childEnv, ...(cfg.image.codexHome ? { CODEX_HOME: cfg.image.codexHome } : {}) };
}

function bridgeArgs(cfg, args) {
  return ['-I', '-B', BRIDGE_WRAPPER, cfg.image.bridge, cfg.image.resolvedHostModel ?? '', ...args];
}

async function runMagick(run, cfg, args, cwd) {
  let result;
  try {
    result = await run(cfg.magickBin, args, {
      cwd,
      env: cfg.childEnv,
      timeoutMs: cfg.timeoutsMs.raster,
      maxOutputBytes: 1_000_000,
      signal: cfg.signal,
    });
  } catch {
    throw new FigureError('magick-unavailable', 'ImageMagick could not be started');
  }
  if (result.aborted) throw new FigureError('aborted');
  if (result.timedOut) throw new FigureError('magick-timeout');
  if (result.code !== 0) throw new FigureError('magick-failed', String(result.stderr || '').slice(0, 300));
  return result;
}

/** Network-free check that gptimage2_codex.py and its Codex auth file are present and not expired. */
export async function checkImageBridge(run, cfg) {
  if (!cfg.image.enabled) return { ok: false, code: 'image-disabled' };
  if (!cfg.image.bridge || !existsSync(cfg.image.bridge)) return { ok: false, code: 'image-bridge-missing' };
  try {
    const result = await run(cfg.image.python, bridgeArgs(cfg, ['--check-auth', '--no-refresh']), {
      env: bridgeEnv(cfg),
      timeoutMs: 15_000,
      maxOutputBytes: 200_000,
      signal: cfg.signal,
    });
    if (result.code === 0 && !result.timedOut) return { ok: true, code: 'ok' };
    return { ok: false, code: classifyBridgeError(result.stderr || result.stdout) };
  } catch {
    return { ok: false, code: 'image-unavailable' };
  }
}

const FALLBACK_HOST_MODELS = ['gpt-6.3-astra'];

/**
 * Generates one monochrome textbook illustration using GPT Image 2 + g3A_11i.png style reference.
 * Passes: `--image <styleRef> --prompt <prompt> --aspect landscape --quality medium|high --output <outPng> --force`.
 * If the configured Codex host model was retired (`image-model`), automatically retries with FALLBACK_HOST_MODELS.
 */
export async function generateIllustration(run, cfg, prompt, outPng, timeoutMs) {
  mkdirSync(path.dirname(outPng), { recursive: true, mode: 0o700 });
  const args = [];
  if (cfg.image.styleRef && existsSync(cfg.image.styleRef)) {
    args.push('--image', cfg.image.styleRef);
  }
  args.push(
    '--prompt', prompt,
    '--aspect', cfg.image.aspect || 'landscape',
    '--quality', cfg.image.quality || 'medium',
    '--output', outPng,
    '--force',
  );
  const candidates = [cfg.image.resolvedHostModel ?? '', ...FALLBACK_HOST_MODELS.filter(m => m !== (cfg.image.resolvedHostModel ?? ''))];
  let lastError = null;
  for (const hostModel of candidates) {
    const attemptCfg = { ...cfg, image: { ...cfg.image, resolvedHostModel: hostModel } };
    let result;
    try {
      result = await run(attemptCfg.image.python, bridgeArgs(attemptCfg, args), {
        cwd: path.dirname(outPng),
        env: bridgeEnv(attemptCfg),
        timeoutMs,
        maxOutputBytes: 1_000_000,
        signal: cfg.signal,
      });
    } catch {
      throw new FigureError('image-unavailable', 'bridge could not be started');
    }
    if (result.aborted) throw new FigureError('aborted');
    if (result.timedOut) throw new FigureError('image-timeout', `no image within ${Math.round(timeoutMs / 1000)} s`);
    if (result.code === 0 && existsSync(outPng)) {
      if (hostModel) cfg.image.resolvedHostModel = hostModel;
      return outPng;
    }
    let message = String(result.stderr || result.stdout || '').trim();
    try { message = String(JSON.parse(message).error ?? message); } catch { /* keep raw */ }
    const code = classifyBridgeError(message);
    lastError = new FigureError(code, message.slice(0, 600));
    if (code !== 'image-model') throw lastError;
  }
  throw lastError ?? new FigureError('image-failed', 'no image generated');
}

/**
 * Cleans raw GPT Image 2 output with ImageMagick:
 *   -background white -alpha remove -alpha off -colorspace Gray -fuzz 3% -trim +repage
 *   -bordercolor white -border 16 -resize <W>x> -strip
 * Encodes to compact WebP (`-quality 86 -define webp:method=6`; falls back to q75/w720 if > maxBytes [350KB]),
 * produces `review.png` from the exact encoded image for Claude Vision QA, and reads exact width/height via `magick identify`.
 */
export async function cleanAndEncodeIllustration(run, cfg, dir, rawPng) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const margin = String(cfg.image.marginPx ?? 16);
  const maxWidth = cfg.image.maxWidth ?? 900;
  const maxBytes = cfg.image.maxBytes ?? 350_000;

  const ladder = [
    { width: maxWidth, quality: 86, label: `webp-q86-w${maxWidth}` },
    { width: Math.min(720, maxWidth), quality: 75, label: `webp-q75-w${Math.min(720, maxWidth)}` },
    { width: Math.min(640, maxWidth), quality: 65, label: `webp-q65-w${Math.min(640, maxWidth)}` },
  ];

  const tried = [];
  let chosen = null;
  for (let i = 0; i < ladder.length; i++) {
    const step = ladder[i];
    const webpPath = path.join(dir, `illustration-${i}.webp`);
    await runMagick(run, cfg, [
      path.resolve(rawPng),
      '-background', 'white',
      '-alpha', 'remove',
      '-alpha', 'off',
      '-colorspace', 'Gray',
      '-fuzz', '3%',
      '-trim', '+repage',
      '-bordercolor', 'white',
      '-border', margin,
      '-resize', `${step.width}x>`,
      '-strip',
      '-quality', String(step.quality),
      '-define', 'webp:method=6',
      webpPath,
    ], dir);
    if (!existsSync(webpPath)) throw new FigureError('encode-failed', 'webp output missing');
    const bytes = statSync(webpPath).size;
    tried.push({ encoding: step.label, bytes });
    chosen = { file: webpPath, bytes, encoding: step.label };
    if (bytes <= maxBytes) break;
  }

  if (!chosen || chosen.bytes > maxBytes * 2) {
    throw new FigureError('figure-too-large', `encoded webp ${chosen?.bytes ?? 0} bytes`);
  }

  // Render exact shipping pixels into review.png for Claude Vision QA
  const reviewPng = path.join(dir, 'review.png');
  await runMagick(run, cfg, [chosen.file, '-strip', reviewPng], dir);
  if (!existsSync(reviewPng)) throw new FigureError('encode-failed', 'review.png missing');

  // Read exact width and height via `magick identify -format '%w %h'`
  const identify = await runMagick(run, cfg, ['identify', '-format', '%w %h', reviewPng], dir);
  const [width = 0, height = 0] = String(identify.stdout ?? '').trim().split(/\s+/).map(Number);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 64 || height < 64) {
    throw new FigureError('encode-failed', `unexpected dimensions: ${String(identify.stdout ?? '').trim()}`);
  }

  const base64 = readFileSync(chosen.file).toString('base64');
  return {
    file: chosen.file,
    reviewPng,
    mimeType: 'image/webp',
    base64,
    bytes: chosen.bytes,
    width,
    height,
    encoding: chosen.encoding,
    tried,
  };
}
