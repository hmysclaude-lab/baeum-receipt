/**
 * Full ATIMATH-grade local pipeline for 배움잇다 (`baeum-receipt`):
 *   Supports `reconstruct` (1..5 items), `revise-item` (1 item), and `redraw-figure` (1 figure or illustration).
 *
 * Stages for `reconstruct` & `revise-item`:
 *   1. Author (`claude -p`, claude-opus-5-5 with claude-sonnet-5-5 fallback, `--json-schema`, source image via Read)
 *   2. Local contract check + KaTeX lint + ati-figure/1 structural check
 *   3. Blind Independent Verification (`claude -p`, never sees claimed answer; re-authors once on mismatch)
 *   4. Illustration Generation (GPT Image 2 + `g3A_11i.png`) -> ImageMagick Gray/WebP/review.png ->
 *      1-pass Claude Vision QA + max 1 Retry (A4) -> uploadIllustration callback
 *      - If bridge is unavailable/limited/cooled down: attaches `illustrationPlan` + `illustrationNeedsCloud: true`
 *        so the Cloudflare Worker completes it seamlessly on Vertex Gemini Image!
 *      - If vision review still fails after 1 retry on an optional illustration (`!plan.required`):
 *        cleanly detaches leading `"그림과 같이"` via `detachFigureReference` and ships text-complete item!
 */
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { callClaude, ClaudeError } from './claude.mjs';
import { cleanAndEncodeIllustration, FigureError, generateIllustration } from './image.mjs';
import {
  authorSystem,
  buildIllustrationReviewPrompt,
  ILLUSTRATION_REVIEW_SYSTEM,
  JUDGE_SCHEMA,
  JUDGE_SYSTEM,
  judgeUser,
  RECONSTRUCT_SCHEMA,
  reconstructUser,
  REDRAW_FIGURE_SCHEMA,
  redrawFigureUser,
  REVIEW_SCHEMA,
  REVISE_ITEM_SCHEMA,
  reviseItemUser,
  VERIFY_SCHEMA,
  VERIFY_SYSTEM,
  verifyUser,
} from './prompts.mjs';
import {
  buildIllustrationGenerationPrompt,
  detachFigureReference,
  FIGURE_REFERENCE_RE,
  guardIllustrationPlanAgainstAnswerLeak,
  sanitizeIllustrationPlan,
} from './style.mjs';
import {
  answersLocallyEqual,
  cleanAlt,
  cleanFigureSpec,
  DIFFICULTIES,
  lintExamItem,
  normalizeExamItem,
  readExamPoints,
  splitPointsMark,
  ValidationError,
  WIRE,
} from './validate.mjs';

export class JobFailure extends Error {
  constructor(code, message = '', { retry = false } = {}) {
    super(message || code);
    this.name = 'JobFailure';
    this.code = code;
    this.userMessage = message || code;
    this.retry = retry;
  }
}

const PERSISTENT_CLAUDE = new Set(['limit', 'auth', 'spawn']);
const BRIDGE_CLOUD_FALLBACK_CODES = new Set([
  'image-limit', 'image-auth', 'image-model', 'image-unavailable', 'image-timeout', 'image-disabled', 'image-bridge-missing',
]);
const FIGURE_REMOVAL_RE = /그림\s*(?:을|은|는|도)?\s*(?:빼|없애|지우|지워|삭제)(?![가-힣]*\s*(?:말|마|않))|그림\s*없이(?!도)|그림이?\s*필요\s*없/;

const strings = value => (Array.isArray(value) ? value.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()) : []);
const choiceIdOf = value => String(value ?? '').trim().replace(/[①-⑤]/g, ch => String('①②③④⑤'.indexOf(ch) + 1)).replace(/^\(?([1-5])\)?[.)]?$/, '$1');

export function makeBudget({ startedAt, leaseSeconds, safetyMs, now }) {
  const deadline = startedAt + leaseSeconds * 1000 - safetyMs;
  const remaining = () => deadline - now();
  return {
    deadline,
    remaining,
    has: ms => remaining() >= ms,
    timeout: (max, reserve = 0) => Math.max(1000, Math.min(max, remaining() - reserve)),
  };
}

/**
 * Writes `payload.image` (either `{ base64, mimeType }` object or `data:image/...;base64,...` string)
 * into `dir` with mode 0600 so `claude -p --tools Read` can inspect it.
 */
export function writeSourceImage(image, dir) {
  if (!image) return null;
  let mimeType = '';
  let b64 = '';
  if (typeof image === 'string') {
    const match = WIRE.sourceImageDataUrl.exec(image.trim());
    if (!match) return null;
    mimeType = match[1];
    b64 = match[2];
  } else if (typeof image === 'object' && !Array.isArray(image)) {
    if (typeof image.base64 !== 'string' || !image.base64.trim()) return null;
    b64 = image.base64.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/=]+$/.test(b64)) return null;
    mimeType = image.mimeType === 'image/png' || image.mimeType === 'image/webp' ? image.mimeType : 'image/jpeg';
  } else {
    return null;
  }
  if (!b64 || b64.length > WIRE.sourceImageB64Chars) return null;
  const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[mimeType] ?? 'jpg';
  const name = `source.${ext}`;
  writeFileSync(path.join(dir, name), Buffer.from(b64, 'base64'), { mode: 0o600 });
  return name;
}

const NUM_TOKEN_RE = /(?<![A-Za-z\\])-?\d+(?:\.\d+)?/g;
function statedNumbersKey(prompt, box) {
  const text = [String(prompt ?? ''), ...(box?.items ?? [])].join('\n').replace(/\(\s*단\s*[,，][^()]*\)/g, ' ');
  return (text.match(NUM_TOKEN_RE) ?? []).map(t => String(Math.abs(Number(t)))).filter(t => t !== 'NaN').sort().join(',');
}

/**
 * Runs one job (`reconstruct` | `revise-item` | `redraw-figure`).
 *
 * `uploadIllustration` callback (injected by worker.mjs or dry-run):
 *   async ({ caseId, mimeType, base64, width, height, alt, prompt, files, itemIndex }) => ItemIllustration | null
 */
export async function runJob(context) {
  const {
    job,
    cfg,
    run,
    guidelines,
    capabilities,
    workDir,
    imageState = { available: () => Boolean(capabilities.image), markDown() {} },
    uploadIllustration = null,
    log = () => {},
    now = Date.now,
  } = context;

  const startedAt = context.startedAt ?? now();
  const budget = makeBudget({ startedAt, leaseSeconds: job.leaseSeconds, safetyMs: cfg.budget.safetyMs, now });
  const report = {
    kind: job.kind,
    leaseSeconds: job.leaseSeconds,
    models: { ...cfg.models },
    attempts: { author: 0, verify: 0, illustration: 0, review: 0 },
    steps: [],
    validation: [],
    verification: [],
    illustrations: [],
    imageBridge: null,
    model: null,
    outcome: null,
    totalMs: 0,
  };
  const savedFiles = [];
  let seq = 0;

  const freshDir = name => {
    const dir = path.join(workDir, `${String(++seq).padStart(2, '0')}-${name}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  };

  const step = async (name, fn) => {
    const began = now();
    try {
      const value = await fn();
      const ms = now() - began;
      report.steps.push({ step: name, ms, ok: true });
      log('step', { step: name, ms, ok: true });
      return value;
    } catch (error) {
      const ms = now() - began;
      const code = String(error?.code ?? error?.name ?? 'error');
      report.steps.push({ step: name, ms, ok: false, code });
      log('step', { step: name, ms, ok: false, code });
      throw error;
    }
  };

  const doneReport = (outcome, extra = {}) => {
    report.outcome = outcome;
    report.totalMs = now() - startedAt;
    Object.assign(report, extra);
    return report;
  };

  const failure = (code, message = '', options = {}) => {
    const err = new JobFailure(code, message, options);
    err.report = doneReport('failed', { reason: code });
    return err;
  };

  const cliFailure = (stage, error) => {
    if (error.code === 'aborted') return failure('shutdown', 'worker shutting down', { retry: true });
    return failure(`${stage}-${error.code}`, `local CLI failed (${stage}:${error.code})`, {
      retry: Boolean(error.retryable) && job.attempt === 1 && error.code !== 'limit',
    });
  };

  // ---- Blind Independent Verification ------------------------------------------------------------------------------

  const verifyOneItem = async (item, { illustrationPlan = null } = {}) => {
    report.attempts.verify++;
    // For text-complete items with optional illustration, verify with leading "그림과 같이" detached so text-only fallback is guaranteed sound.
    const isTextCompleteIll = Boolean(illustrationPlan?.needed) && !illustrationPlan.required && !item.figure;
    const detachedPrompt = isTextCompleteIll && FIGURE_REFERENCE_RE.test(item.prompt)
      ? detachFigureReference(item.prompt)
      : null;
    const itemToSolve = detachedPrompt ? { ...item, prompt: detachedPrompt } : item;
    const verifyOpts = item.figure
      ? { figureSpec: item.figure }
      : (illustrationPlan?.needed && illustrationPlan.required ? { illustrationScene: illustrationPlan.scene } : {});

    const blind = await callClaude(run, cfg, {
      role: 'verify',
      model: cfg.models.verify,
      effort: cfg.effort.verify,
      cwd: freshDir('verify'),
      system: VERIFY_SYSTEM,
      schema: VERIFY_SCHEMA,
      prompt: verifyUser(itemToSolve, verifyOpts),
      timeoutMs: budget.timeout(cfg.timeoutsMs.verify),
    });

    const data = blind.data;
    const issues = strings(data.issues);
    const solvedAnswer = String(data.solvedAnswer ?? '').trim().slice(0, 600);
    const wellPosed = data.wellPosed === true;
    let matches = false;
    let judged = false;

    if (item.responseKind === 'multiple-choice') {
      const ids = new Set((item.choices ?? []).map(c => c.id));
      const claimed = item.answer.choiceId;
      const solved = choiceIdOf(data.solvedChoiceId);
      const correct = [...new Set(strings(data.correctChoiceIds).map(choiceIdOf))].filter(id => ids.has(id));
      matches = wellPosed && solved === claimed && correct.length === 1 && correct[0] === claimed;
      if (solved !== claimed) {
        issues.push(`독립 검산이 고른 답은 ${ids.has(solved) ? `보기 ${solved}` : '보기에 없음'}(${solvedAnswer || '값 없음'})인데 제시된 정답은 보기 ${claimed}입니다.`);
      }
      if (correct.length !== 1) {
        issues.push(`독립 검산에서 옳은 보기가 ${correct.length}개로 판정되었습니다. 정답은 유일해야 합니다.`);
      }
    } else {
      const claimed = [item.answer.canonical, ...(item.answer.acceptable ?? [])].filter(Boolean);
      const local = item.responseKind !== 'essay' && claimed.some(c => answersLocallyEqual(solvedAnswer, c));
      if (local) {
        matches = wellPosed;
      } else if (!budget.has(15_000)) {
        issues.push('검산 답 동치 판정 시간이 부족했습니다.');
      } else {
        judged = true;
        const verdict = await callClaude(run, cfg, {
          role: 'judge',
          model: cfg.models.verify,
          effort: 'low',
          cwd: freshDir('judge'),
          system: JUDGE_SYSTEM,
          schema: JUDGE_SCHEMA,
          prompt: judgeUser(itemToSolve, solvedAnswer, verifyOpts),
          timeoutMs: budget.timeout(cfg.timeoutsMs.judge),
        });
        matches = wellPosed && verdict.data.matches === true;
        issues.push(...strings(verdict.data.issues));
        if (verdict.data.matches !== true) {
          issues.push(`독립 검산의 답(${solvedAnswer || '없음'})이 제시된 정답과 다릅니다.`);
        }
      }
    }
    if (!wellPosed) issues.push('독립 검산이 문항의 조건 불완전 또는 해의 비유일성을 지적했습니다.');
    return { solvedAnswer, matches, issues: [...new Set(issues)], judged, wellPosed };
  };

  // ---- Illustration Generation + 1-pass Vision QA + max 1 Retry (A4) ----------------------------------------------

  const reviewIllustration = async ({ stem, plan, answerCanonical, reviewPng }) => {
    report.attempts.review++;
    const dir = freshDir('review-ill');
    const file = 'review.png';
    copyFileSync(reviewPng, path.join(dir, file));
    const result = await callClaude(run, cfg, {
      role: 'review',
      model: cfg.models.review,
      effort: cfg.effort.review,
      cwd: dir,
      allowRead: true,
      system: ILLUSTRATION_REVIEW_SYSTEM,
      schema: REVIEW_SCHEMA,
      prompt: buildIllustrationReviewPrompt({
        stem,
        scene: plan.scene,
        allowedText: plan.allowedText,
        comprehensionGoal: plan.comprehensionGoal,
        mustShow: plan.mustShow,
        mustHide: plan.mustHide,
        answerCanonical,
        file,
      }),
      timeoutMs: budget.timeout(cfg.timeoutsMs.review),
    });
    const issues = strings(result.data.issues);
    const ok = result.data.ok === true;
    return { ok, issues: ok ? issues : (issues.length ? issues : ['삽화가 시험지 기준을 충족하지 못했습니다.']) };
  };

  /**
   * Produces and reviews one monochrome textbook illustration (max 1 retry = 2 attempts, A4).
   * Returns:
   *   { status: 'uploaded', illustration, files, attempts }
   *   { status: 'cloud-fallback', plan, code, attempts }
   *   { status: 'rejected', plan, issues, attempts }
   */
  const produceIllustration = async ({ stem, answerCanonical, plan, caseId, teacherRequest = '', itemIndex = 0 }) => {
    const rawCleanPlan = sanitizeIllustrationPlan(plan);
    if (!rawCleanPlan) return { status: 'none', attempts: [] };
    const cleanPlan = guardIllustrationPlanAgainstAnswerLeak(rawCleanPlan, stem, answerCanonical);
    cleanPlan.alt = cleanAlt(cleanPlan.alt);

    if (!imageState.available()) {
      log('illustration_cloud_handoff', { reason: 'bridge-unavailable' });
      return { status: 'cloud-fallback', plan: cleanPlan, code: 'image-unavailable', attempts: [] };
    }

    const attempts = [];
    let issues = [];
    const maxAttempts = cfg.maxIllustrationAttempts; // default 2 (1 initial + max 1 retry)

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (!budget.has(cfg.budget.imageMinMs + cfg.budget.reviewMinMs)) {
        log('illustration_cloud_handoff', { reason: 'budget' });
        return { status: 'cloud-fallback', plan: cleanPlan, code: 'budget', attempts };
      }

      const fullPrompt = buildIllustrationGenerationPrompt(cleanPlan.scene, {
        allowedText: cleanPlan.allowedText,
        comprehensionGoal: cleanPlan.comprehensionGoal,
        mustShow: cleanPlan.mustShow,
        mustHide: cleanPlan.mustHide,
        issues,
        teacherRequest,
      });

      const entry = { attempt, ok: false };
      let encoded = null;
      try {
        report.attempts.illustration++;
        const dir = freshDir(`ill-${itemIndex}-${attempt}`);
        const rawPng = path.join(dir, 'raw.png');
        await step('image', () =>
          generateIllustration(run, cfg, fullPrompt, rawPng, budget.timeout(cfg.timeoutsMs.image, cfg.budget.reviewMinMs)),
        );
        report.imageBridge = { ok: true };
        encoded = await step('encode', () => cleanAndEncodeIllustration(run, cfg, dir, rawPng));
        Object.assign(entry, { bytes: encoded.bytes, width: encoded.width, height: encoded.height, encoding: encoded.encoding });
      } catch (error) {
        if (error instanceof FigureError && error.code === 'aborted') {
          throw failure('shutdown', 'worker shutting down', { retry: true });
        }
        const code = error instanceof FigureError ? error.code : 'image-failed';
        entry.code = code;
        attempts.push(entry);
        if (BRIDGE_CLOUD_FALLBACK_CODES.has(code) || code === 'magick-unavailable') {
          report.imageBridge = { ok: false, code, detail: error?.detail || code };
          imageState.markDown(code);
          log('illustration_cloud_handoff', { reason: code });
          return { status: 'cloud-fallback', plan: cleanPlan, code, attempts };
        }
        issues = [error?.detail || `이미지 후처리 실패(${code})`];
        continue;
      }

      // Lightweight 1-pass Vision QA check
      try {
        if (!budget.has(cfg.budget.reviewMinMs)) {
          log('illustration_cloud_handoff', { reason: 'review-budget' });
          return { status: 'cloud-fallback', plan: cleanPlan, code: 'budget', attempts };
        }
        const verdict = await step('review-ill', () =>
          reviewIllustration({ stem, plan: cleanPlan, answerCanonical, reviewPng: encoded.reviewPng }),
        );
        entry.ok = verdict.ok;
        entry.issues = verdict.issues;
        attempts.push(entry);

        if (verdict.ok) {
          const fileBundle = { webp: encoded.file, reviewPng: encoded.reviewPng, itemIndex };
          savedFiles.push(fileBundle);
          let uploaded = null;
          if (typeof uploadIllustration === 'function') {
            try {
              uploaded = await step('upload-ill', () =>
                uploadIllustration({
                  caseId,
                  mimeType: encoded.mimeType,
                  base64: encoded.base64,
                  width: encoded.width,
                  height: encoded.height,
                  alt: cleanPlan.alt,
                  prompt: cleanPlan.scene.slice(0, 1500),
                  files: fileBundle,
                  itemIndex,
                }),
              );
            } catch {
              log('illustration_upload_failed', { itemIndex });
              return { status: 'cloud-fallback', plan: cleanPlan, code: 'upload-failed', attempts };
            }
          }
          if (!uploaded) {
            return { status: 'cloud-fallback', plan: cleanPlan, code: 'upload-empty', attempts };
          }
          return { status: 'uploaded', illustration: uploaded, files: fileBundle, attempts };
        }
        issues = verdict.issues;
      } catch (error) {
        if (error instanceof ClaudeError) {
          if (error.code === 'aborted') throw failure('shutdown', 'worker shutting down', { retry: true });
          entry.code = `review-${error.code}`;
          attempts.push(entry);
          if (PERSISTENT_CLAUDE.has(error.code)) {
            return { status: 'cloud-fallback', plan: cleanPlan, code: `review-${error.code}`, attempts };
          }
          issues = ['검수 호출 오류로 다시 생성합니다.'];
          continue;
        }
        throw error;
      }
    }

    return { status: 'rejected', plan: cleanPlan, issues, attempts };
  };

  /** Applies illustration generation outcome to a normalized item (mutates item fields cleanly). */
  const applyIllustrationToItem = async ({ item, plan, caseId, teacherRequest, itemIndex }) => {
    if (!plan?.needed || item.figure) {
      return { usedGptImage2: false, requiredFailed: false, issues: [] };
    }
    const outcome = await produceIllustration({
      stem: item.prompt,
      answerCanonical: item.answer?.canonical || '',
      plan,
      caseId,
      teacherRequest,
      itemIndex,
    });
    report.illustrations.push({ itemIndex, status: outcome.status, code: outcome.code ?? null, attempts: outcome.attempts });

    if (outcome.status === 'uploaded') {
      item.illustration = outcome.illustration;
      return { usedGptImage2: true, requiredFailed: false, issues: [] };
    }
    if (outcome.status === 'cloud-fallback') {
      item.illustration = null;
      item.illustrationPlan = outcome.plan;
      item.illustrationNeedsCloud = true;
      return { usedGptImage2: false, requiredFailed: false, issues: [] };
    }
    if (outcome.status === 'rejected') {
      item.illustration = null;
      if (!outcome.plan.required) {
        const detached = detachFigureReference(item.prompt);
        if (detached) {
          item.prompt = detached;
          log('illustration_detached', { itemIndex });
        }
        return { usedGptImage2: false, requiredFailed: false, issues: outcome.issues };
      }
      // Required illustration rejected after retry: try clean detach if possible, otherwise report requiredFailed
      const detached = detachFigureReference(item.prompt);
      if (detached) {
        item.prompt = detached;
        return { usedGptImage2: false, requiredFailed: false, issues: outcome.issues };
      }
      return { usedGptImage2: false, requiredFailed: true, issues: outcome.issues };
    }
    return { usedGptImage2: false, requiredFailed: false, issues: [] };
  };

  // ===================================================================================================================
  // JOB KIND 1: `reconstruct` (1..5 items)
  // ===================================================================================================================
  if (job.kind === 'reconstruct') {
    const payload = job.payload;
    const difficulty = DIFFICULTIES.includes(payload.difficulty) ? payload.difficulty : 'same';
    const responseKind = payload.responseKind || 'auto';
    const count = Math.max(1, Math.min(5, Number(payload.count) || 1));
    const includePoints = payload.includePoints === true;
    const drawMode = payload.drawMode || 'auto';
    const teacherRequest = String(payload.teacherRequest ?? '').trim();
    const caseId = String(payload.caseId ?? '');

    let feedback = null;
    let textOnly = false;
    let lastFailure = 'author-invalid';

    for (let attempt = 1; attempt <= cfg.maxAuthorAttempts; attempt++) {
      if (!budget.has(cfg.budget.authorMinMs + cfg.budget.verifyMinMs)) {
        throw failure(attempt === 1 ? 'budget' : `${lastFailure};budget`, '남은 작업 시간이 부족합니다.');
      }
      report.attempts.author = attempt;

      let authored;
      try {
        const dir = freshDir('author');
        const imageFile = writeSourceImage(payload.image, dir);
        authored = await step('author', () =>
          callClaude(run, cfg, {
            role: 'author',
            model: cfg.models.author,
            effort: cfg.effort.author,
            cwd: dir,
            allowRead: Boolean(imageFile),
            system: authorSystem(guidelines),
            schema: RECONSTRUCT_SCHEMA,
            prompt: reconstructUser({ payload, imageFile, feedback, textOnly }),
            timeoutMs: budget.timeout(cfg.timeoutsMs.author, cfg.budget.verifyMinMs),
          }),
        );
      } catch (error) {
        if (!(error instanceof ClaudeError)) throw error;
        if (['parse', 'empty', 'timeout'].includes(error.code)) {
          lastFailure = `author-${error.code}`;
          feedback = error.code === 'timeout' ? null : ['직전 출력이 지정된 JSON 형식이 아니었습니다. JSON 객체 하나만 출력하세요.'];
          continue;
        }
        throw cliFailure('author', error);
      }
      report.model = authored.model;

      const rawItems = Array.isArray(authored.data?.items) ? authored.data.items.slice(0, count) : [];
      if (!rawItems.length) {
        feedback = ['items 배열이 비어 있습니다. 요청한 개수의 문항을 생성하세요.'];
        report.validation.push({ attempt, issues: feedback });
        lastFailure = 'author-empty-items';
        continue;
      }

      const normalized = [];
      const validationIssues = [];
      for (let idx = 0; idx < rawItems.length; idx++) {
        try {
          const norm = normalizeExamItem(rawItems[idx], {
            difficulty,
            responseKind,
            includePoints,
            drawMode: textOnly ? 'figure' : drawMode,
          });
          const lint = lintExamItem(norm.item, { requireFiveChoices: true, illustrationPlan: norm.illustrationPlan });
          const allIssues = [...norm.figureErrors, ...lint];
          if (allIssues.length) {
            validationIssues.push(...allIssues.map(msg => `[문항 ${idx + 1}] ${msg}`));
          } else {
            normalized.push(norm);
          }
        } catch (error) {
          if (!(error instanceof ValidationError)) throw error;
          validationIssues.push(`[문항 ${idx + 1}] ${error.message}`);
        }
      }
      if (normalized.length < rawItems.length || normalized.length === 0) {
        feedback = validationIssues;
        report.validation.push({ attempt, issues: feedback });
        lastFailure = 'author-invalid';
        continue;
      }

      // Blind independent verification of every item
      const verifyFailures = [];
      for (let idx = 0; idx < normalized.length; idx++) {
        if (!budget.has(cfg.budget.verifyMinMs)) throw failure('budget', '검산 시간이 부족합니다.');
        let verdict;
        try {
          verdict = await step(`verify-${idx + 1}`, () =>
            verifyOneItem(normalized[idx].item, { illustrationPlan: normalized[idx].illustrationPlan }),
          );
        } catch (error) {
          if (!(error instanceof ClaudeError)) throw error;
          throw cliFailure('verify', error);
        }
        report.verification.push({ attempt, itemIndex: idx, ...verdict });
        if (!verdict.matches) {
          verifyFailures.push(...verdict.issues.map(msg => `[문항 ${idx + 1}] ${msg}`));
        }
      }
      if (verifyFailures.length) {
        feedback = ['독립 검산에서 오류가 발견되었습니다.', ...verifyFailures];
        lastFailure = 'verify-mismatch';
        continue;
      }

      // Illustration generation + Vision QA + upload (or seamless cloud handoff)
      let usedGptImage2 = false;
      let anyRequiredIllFailed = false;
      const requiredIssues = [];

      for (let idx = 0; idx < normalized.length; idx++) {
        const res = await applyIllustrationToItem({
          item: normalized[idx].item,
          plan: normalized[idx].illustrationPlan,
          caseId,
          teacherRequest,
          itemIndex: idx,
        });
        if (res.usedGptImage2) usedGptImage2 = true;
        if (res.requiredFailed) {
          anyRequiredIllFailed = true;
          requiredIssues.push(...res.issues);
        }
      }

      if (anyRequiredIllFailed && attempt < cfg.maxAuthorAttempts) {
        textOnly = true;
        feedback = ['필수 삽화가 검수를 통과하지 못했습니다. 삽화 없이 글만으로 완결된 문항으로 다시 출제하세요.', ...requiredIssues.slice(0, 4)];
        lastFailure = 'illustration-review-failed';
        continue;
      }

      const model = `local:${authored.model}${usedGptImage2 ? '+gptimage2' : ''}`.slice(0, WIRE.modelChars);
      const original = String(authored.data.original ?? payload.originalProblem ?? '').trim().slice(0, 500);
      const items = normalized.map(n => n.item);
      doneReport('done', { model, itemCount: items.length });
      return { model, result: { original, items }, files: savedFiles, report };
    }

    throw failure(lastFailure, `문항 생성 실패(${lastFailure})`);
  }

  // ===================================================================================================================
  // JOB KIND 2: `revise-item` (1 item)
  // ===================================================================================================================
  if (job.kind === 'revise-item') {
    const payload = job.payload;
    const current = payload.item && typeof payload.item === 'object' ? payload.item : null;
    if (!current || !String(current.prompt ?? '').trim()) {
      throw failure('invalid-payload', '고칠 문항이 없습니다.');
    }
    const teacherRequest = String(payload.teacherRequest ?? '').trim();
    if (!teacherRequest) throw failure('invalid-payload', '교사 수정 요청이 비어 있습니다.');

    const dropFigure = FIGURE_REMOVAL_RE.test(teacherRequest);
    const drawMode = dropFigure ? 'figure' : (payload.drawMode || 'auto');
    const fixedPoints = readExamPoints(current.points);
    const beforeNumbers = statedNumbersKey(splitPointsMark(current.prompt).stem, current.box);
    const caseId = String(payload.caseId ?? '');

    let feedback = null;
    let textOnly = dropFigure;
    let lastFailure = 'author-invalid';

    for (let attempt = 1; attempt <= cfg.maxAuthorAttempts; attempt++) {
      if (!budget.has(cfg.budget.authorMinMs + cfg.budget.verifyMinMs)) {
        throw failure(attempt === 1 ? 'budget' : `${lastFailure};budget`, '남은 작업 시간이 부족합니다.');
      }
      report.attempts.author = attempt;

      let authored;
      try {
        const dir = freshDir('revise');
        const imageFile = writeSourceImage(payload.image, dir);
        authored = await step('author', () =>
          callClaude(run, cfg, {
            role: 'author',
            model: cfg.models.author,
            effort: cfg.effort.author,
            cwd: dir,
            allowRead: Boolean(imageFile),
            system: authorSystem(guidelines),
            schema: REVISE_ITEM_SCHEMA,
            prompt: reviseItemUser({ payload, imageFile, feedback, textOnly }),
            timeoutMs: budget.timeout(cfg.timeoutsMs.author, cfg.budget.verifyMinMs),
          }),
        );
      } catch (error) {
        if (!(error instanceof ClaudeError)) throw error;
        if (['parse', 'empty', 'timeout'].includes(error.code)) {
          lastFailure = `author-${error.code}`;
          feedback = error.code === 'timeout' ? null : ['지정된 JSON 형식으로 다시 출력하세요.'];
          continue;
        }
        throw cliFailure('author', error);
      }
      report.model = authored.model;

      const rawItem = authored.data?.item;
      const keepFigure = authored.data?.keepFigure === true && !dropFigure;
      const keepIllustration = authored.data?.keepIllustration === true && !dropFigure && !textOnly;

      let norm;
      try {
        norm = normalizeExamItem(rawItem, {
          difficulty: DIFFICULTIES.includes(current.difficulty) ? current.difficulty : 'same',
          fixedPoints,
          drawMode: textOnly ? 'figure' : drawMode,
        });
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        feedback = [error.message];
        report.validation.push({ attempt, issues: feedback });
        lastFailure = 'author-invalid';
        continue;
      }

      const afterNumbers = statedNumbersKey(norm.item.prompt, norm.item.box);
      const numbersChanged = afterNumbers !== beforeNumbers;

      // Apply keepFigure / keepIllustration safely
      if (dropFigure) {
        norm.item.figure = null;
        norm.item.illustration = null;
        norm.illustrationPlan = null;
      } else {
        if (keepFigure && !norm.item.figure && current.figure) {
          if (numbersChanged) {
            feedback = ['문항의 수치가 바뀌었는데 기존 도판을 그대로 유지(keepFigure=true)했습니다. 새 수치에 맞게 figure를 다시 작성하세요.'];
            report.validation.push({ attempt, issues: feedback });
            lastFailure = 'stale-figure';
            continue;
          }
          const cleanedCurrent = cleanFigureSpec(current.figure);
          if (cleanedCurrent.figure) norm.item.figure = cleanedCurrent.figure;
        }
        if (keepIllustration && !norm.item.figure && !norm.illustrationPlan && current.illustration) {
          norm.item.illustration = current.illustration;
        }
      }

      const lint = lintExamItem(norm.item, { requireFiveChoices: true, illustrationPlan: norm.illustrationPlan });
      const allIssues = [...norm.figureErrors, ...lint];
      if (allIssues.length) {
        feedback = allIssues;
        report.validation.push({ attempt, issues: feedback });
        lastFailure = 'author-invalid';
        continue;
      }

      // Blind verification
      if (!budget.has(cfg.budget.verifyMinMs)) throw failure('budget', '검산 시간이 부족합니다.');
      let verdict;
      try {
        verdict = await step('verify', () =>
          verifyOneItem(norm.item, { illustrationPlan: norm.illustrationPlan }),
        );
      } catch (error) {
        if (!(error instanceof ClaudeError)) throw error;
        throw cliFailure('verify', error);
      }
      report.verification.push({ attempt, itemIndex: 0, ...verdict });
      if (!verdict.matches) {
        feedback = ['수정된 문항의 독립 검산에서 오류가 발견되었습니다.', ...verdict.issues];
        lastFailure = 'verify-mismatch';
        continue;
      }

      // Illustration generation (only if a new illustrationPlan was authored)
      const illRes = await applyIllustrationToItem({
        item: norm.item,
        plan: norm.illustrationPlan,
        caseId,
        teacherRequest,
        itemIndex: 0,
      });
      if (illRes.requiredFailed && attempt < cfg.maxAuthorAttempts) {
        textOnly = true;
        feedback = ['새 삽화가 검수를 통과하지 못했습니다. 삽화 없이 글만으로 완결되게 수정하세요.', ...illRes.issues.slice(0, 4)];
        lastFailure = 'illustration-review-failed';
        continue;
      }

      const model = `local:${authored.model}${illRes.usedGptImage2 ? '+gptimage2' : ''}`.slice(0, WIRE.modelChars);
      doneReport('done', { model });
      return { model, result: { item: norm.item }, files: savedFiles, report };
    }

    throw failure(lastFailure, `문항 수정 실패(${lastFailure})`);
  }

  // ===================================================================================================================
  // JOB KIND 3: `redraw-figure` (1 figure or illustration)
  // ===================================================================================================================
  if (job.kind === 'redraw-figure') {
    const payload = job.payload;
    const promptText = String(payload.prompt ?? '').trim();
    if (!promptText) throw failure('invalid-payload', '그림을 그릴 문항이 없습니다.');

    const drawMode = payload.drawMode || 'auto';
    const teacherRequest = String(payload.teacherRequest ?? '').trim();
    const caseId = String(payload.caseId ?? '');

    let feedback = null;
    let lastNote = '그림을 그리지 못했습니다.';
    let answeredModel = cfg.models.figure;

    for (let attempt = 1; attempt <= cfg.maxAuthorAttempts; attempt++) {
      if (!budget.has(cfg.budget.authorMinMs)) {
        throw failure('budget', '남은 작업 시간이 부족합니다.');
      }
      report.attempts.author = attempt;

      let drawn;
      try {
        const dir = freshDir('redraw');
        const imageFile = writeSourceImage(payload.image, dir);
        drawn = await step('redraw-plan', () =>
          callClaude(run, cfg, {
            role: 'figure',
            model: cfg.models.figure,
            effort: cfg.effort.figure,
            cwd: dir,
            allowRead: Boolean(imageFile),
            system: authorSystem(guidelines),
            schema: REDRAW_FIGURE_SCHEMA,
            prompt: redrawFigureUser({ payload, imageFile, feedback }),
            timeoutMs: budget.timeout(cfg.timeoutsMs.author, cfg.budget.reviewMinMs),
          }),
        );
      } catch (error) {
        if (!(error instanceof ClaudeError)) throw error;
        if (['parse', 'empty', 'timeout'].includes(error.code)) {
          feedback = ['지정된 JSON 형식으로 다시 출력하세요.'];
          continue;
        }
        throw cliFailure('figure', error);
      }
      answeredModel = drawn.model;
      report.model = drawn.model;

      const mode = drawMode === 'figure' ? 'figure' : drawMode === 'illustration' ? 'illustration' : (drawn.data?.mode || 'none');
      const note = String(drawn.data?.note ?? '').trim().slice(0, 300);

      if (mode === 'figure') {
        const cleaned = cleanFigureSpec(drawn.data?.figure);
        if (cleaned.figure) {
          const model = `local:${answeredModel}`.slice(0, WIRE.modelChars);
          doneReport('done', { model, mode: 'figure' });
          return {
            model,
            result: {
              figure: cleaned.figure,
              illustration: null,
              illustrationPlan: null,
              illustrationNeedsCloud: false,
              note: '',
            },
            files: savedFiles,
            report,
          };
        }
        feedback = cleaned.errors.length ? cleaned.errors : ['figure 객체가 비어 있습니다. 정확한 ati-figure/1 JSON을 작성하세요.'];
        lastNote = note || feedback[0];
        report.validation.push({ attempt, issues: feedback });
        continue;
      }

      if (mode === 'illustration') {
        const plan = sanitizeIllustrationPlan(drawn.data?.illustrationPlan);
        if (!plan) {
          feedback = ['mode가 "illustration"인데 illustrationPlan.scene이 비어 있습니다. 영어 장면 묘사를 작성하세요.'];
          lastNote = note || feedback[0];
          report.validation.push({ attempt, issues: feedback });
          continue;
        }

        const outcome = await produceIllustration({
          stem: promptText,
          answerCanonical: String(payload.answer?.canonical ?? ''),
          plan,
          caseId,
          teacherRequest,
          itemIndex: 0,
        });
        report.illustrations.push({ itemIndex: 0, status: outcome.status, code: outcome.code ?? null, attempts: outcome.attempts });

        if (outcome.status === 'uploaded') {
          const model = `local:${answeredModel}+gptimage2`.slice(0, WIRE.modelChars);
          doneReport('done', { model, mode: 'illustration' });
          return {
            model,
            result: {
              figure: null,
              illustration: outcome.illustration,
              illustrationPlan: null,
              illustrationNeedsCloud: false,
              note: '',
            },
            files: savedFiles,
            report,
          };
        }

        if (outcome.status === 'cloud-fallback') {
          const model = `local:${answeredModel}`.slice(0, WIRE.modelChars);
          doneReport('done', { model, mode: 'illustration-cloud-fallback' });
          return {
            model,
            result: {
              figure: null,
              illustration: null,
              illustrationPlan: outcome.plan,
              illustrationNeedsCloud: true,
              note: '',
            },
            files: savedFiles,
            report,
          };
        }

        // Rejected after vision QA + retry
        const model = `local:${answeredModel}`.slice(0, WIRE.modelChars);
        const failNote = `삽화가 시험지 검수 기준을 통과하지 못했습니다: ${(outcome.issues ?? []).slice(0, 2).join('; ')}`.slice(0, 300);
        doneReport('done', { model, mode: 'illustration-rejected' });
        return {
          model,
          result: {
            figure: null,
            illustration: null,
            illustrationPlan: null,
            illustrationNeedsCloud: false,
            note: failNote,
          },
          files: savedFiles,
          report,
        };
      }

      // mode === 'none'
      const model = `local:${answeredModel}`.slice(0, WIRE.modelChars);
      doneReport('done', { model, mode: 'none' });
      return {
        model,
        result: {
          figure: null,
          illustration: null,
          illustrationPlan: null,
          illustrationNeedsCloud: false,
          note: note || '이 문항은 그림 없이 풀 수 있습니다.',
        },
        files: savedFiles,
        report,
      };
    }

    const model = `local:${answeredModel}`.slice(0, WIRE.modelChars);
    doneReport('done', { model, mode: 'none' });
    return {
      model,
      result: {
        figure: null,
        illustration: null,
        illustrationPlan: null,
        illustrationNeedsCloud: false,
        note: lastNote,
      },
      files: savedFiles,
      report,
    };
  }

  throw failure('unsupported-kind', `지원하지 않는 작업 종류입니다: ${job.kind}`);
}
