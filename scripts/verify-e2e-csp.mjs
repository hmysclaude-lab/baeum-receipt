#!/usr/bin/env node
/**
 * Live Cloudflare Workers (`workerd`) + Headless Chrome Strict-CSP E2E Verifier.
 * Verifies:
 * - Zero CSP violations (`securitypolicyviolation` + `/api/csp-report`)
 * - Zero console/page errors
 * - Live zero-eval BigInt calculation verifier under `script-src 'self'`
 * - KaTeX math + `ati-figure/1` SVG `data:image/svg+xml` + QR `data:image/png` + `html2canvas` PNG download
 * - Public student receipt `/r/<32hex>` with zero teacher answer leak
 * - Review Queue & 2022 Curriculum Lineage Map
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
let chromium;
for (const p of [
  'playwright',
  '/Volumes/ssdmacmini 1/han ex/aa/math-learning-bridge/node_modules/playwright',
  '/opt/homebrew/lib/node_modules/playwright',
]) {
  try {
    ({ chromium } = require(p));
    break;
  } catch {
    // try next path
  }
}
if (!chromium) throw new Error('Playwright not found');

const PORT = 8793;
const BASE = `http://127.0.0.1:${PORT}`;
const child = spawn('npx', ['wrangler', 'dev', '--local', '--port', String(PORT), '--ip', '127.0.0.1'], {
  stdio: ['ignore', 'pipe', 'pipe'],
});

async function waitUp() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error('workerd did not start');
}

const cspViolations = [];
const pageErrors = [];
const consoleErrors = [];

try {
  await waitUp();
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 920 } });
  const page = await ctx.newPage();

  page.on('pageerror', (e) => pageErrors.push(String(e)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('request', (req) => {
    if (req.url().includes('/api/csp-report')) {
      cspViolations.push(req.postData() || 'csp-report-sent');
    }
  });
  await page.addInitScript(() => {
    window.__cspEvents = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      window.__cspEvents.push({
        directive: e.violatedDirective,
        blocked: e.blockedURI,
      });
    });
  });

  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('text=배움잇다', { timeout: 10000 });

  // 1. Open full S/E/P/S sample
  await page.getByRole('button', { name: /중1 유리수 예시 체험/ }).click();
  await page.waitForSelector('button[data-stage="reflect"]', { timeout: 8000 });

  // 2. Navigate to Reflect (S 성찰 · 재구성) tab & verify Atimath author BigInt verifier + SVG figure + 배움잇다 Graph Map
  await page.locator('button[data-stage="reflect"]').click();
  await page.waitForSelector('.variant-pill-btn', { timeout: 8000 });

  // Open Atimath Author Editor on first variant -> test live BigInt CSP-safe verifier
  await page.getByRole('radio', { name: /문항 편집 · 저작/ }).click();
  const canonicalInput = page.locator('input[id^="author-canonical-"]').first();
  await canonicalInput.fill('99');
  await page.waitForSelector('text=경고: 검산 불일치', { timeout: 5000 });
  await canonicalInput.fill('$-\\frac{3}{2}$');
  await page.waitForSelector('text=검산 일치', { timeout: 5000 });
  await page.getByRole('radio', { name: /문제 풀기 · 연습장/ }).click();

  // Open 배움잇다 interactive lineage graph modal & close with Escape
  await page.getByRole('button', { name: '배움잇다 계통도 맵으로 보기' }).click();
  await page.waitForSelector('[role="dialog"] svg path', { timeout: 5000 });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);

  // Switch to 2nd variant (SVG linear-function graph) & verify strict-CSP data:image/svg+xml
  await page.locator('.variant-pill-btn').nth(1).click();
  await page.waitForSelector('.variant-card figure.ac-figure img[src^="data:image/svg+xml"]', { timeout: 8000 });

  // 3. Issue Variant Receipt -> QR link -> Verify PNG canvas (html2canvas under strict CSP) -> Open /r/:token
  await page.locator('.variant-card').getByRole('button', { name: /이 문항으로 영수증 발급/ }).click();
  await page.waitForSelector('.receipt-paper figure.ac-figure img[src^="data:image/svg+xml"]', { timeout: 8000 });
  await page.getByRole('button', { name: /QR·학생 링크 발급/ }).click();
  await page.waitForSelector('.receipt-qr-row img[src^="data:image/png"]', { timeout: 8000 });
  const shareHref = await page.locator('a', { hasText: '학생 화면' }).getAttribute('href');
  if (!shareHref || !/\/(?:r\/[a-f0-9]{32}|(?=.*[2-9])[23456789A-HJ-NP-Z]{6})$/i.test(shareHref)) {
    throw new Error(`Invalid shareHref: ${shareHref}`);
  }
  await page.waitForSelector('.receipt-code-pill', { timeout: 5000 });

  const katexCount = await page.locator('.receipt-paper .katex').count();
  if (katexCount < 2) throw new Error(`Expected KaTeX nodes in receipt, got ${katexCount}`);

  const downloadPromise = page.waitForEvent('download', { timeout: 10000 });
  await page.getByRole('button', { name: /PNG 저장/ }).click();
  const dl = await downloadPromise;
  const dlPath = await dl.path();
  const pngSize = dlPath ? fs.statSync(dlPath).size : 0;
  if (pngSize < 5000) throw new Error(`PNG too small: ${pngSize}`);

  // Test student public receipt route /r/<32hex> under workerd strict CSP
  const page2 = await ctx.newPage();
  page2.on('pageerror', (e) => pageErrors.push(`r-page: ${e}`));
  page2.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(`r-page: ${msg.text()}`);
  });
  await page2.addInitScript(() => {
    window.__cspEvents = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      window.__cspEvents.push({ directive: e.violatedDirective, blocked: e.blockedURI });
    });
  });
  await page2.goto(shareHref, { waitUntil: 'networkidle' });
  await page2.waitForSelector('.receipt-paper figure.ac-figure img[src^="data:image/svg+xml"]', { timeout: 8000 });
  const rText = await page2.textContent('.receipt-paper');
  if (rText.includes('교사용') || rText.includes('solutionSteps')) {
    throw new Error('Teacher-only text leaked into student receipt!');
  }
  const rCspEvents = await page2.evaluate(() => window.__cspEvents || []);

  // 4. Test Cases / Review Queue & Curriculum Lineage Map
  await page.getByRole('button', { name: '닫기' }).click();
  // Select tabs by id, not position: tabs were added (제출함) and master-only tabs come and go.
  await page.locator('.main-nav [data-nav="cases"]').click();
  await page.waitForSelector('.case-record', { timeout: 8000 });
  await page.locator('.main-nav [data-nav="curriculum"]').click();
  await page.waitForSelector('.lineage-shell .lineage-lanes', { timeout: 8000 });

  // 5. Verify mobile 390x844 has zero horizontal overflow across views
  const mCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const mPage = await mCtx.newPage();
  await mPage.goto(BASE, { waitUntil: 'networkidle' });
  const mobileOverflows = [];
  const checkOverflow = async (label) => {
    const diff = await mPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (diff > 0) mobileOverflows.push({ label, diff });
  };
  await checkOverflow('home');
  await mPage.getByRole('button', { name: /중1 유리수 예시 체험/ }).click();
  await checkOverflow('scan');
  await mPage.locator('.main-nav [data-nav="submissions"]').click();
  await checkOverflow('submissions');
  await mPage.locator('.main-nav [data-nav="cases"]').click();
  await checkOverflow('cases');
  await mPage.locator('.main-nav [data-nav="curriculum"]').click();
  await checkOverflow('curriculum');
  await mPage.locator('.main-nav [data-nav="settings"]').click();
  await checkOverflow('settings');
  await mCtx.close();
  if (mobileOverflows.length) {
    throw new Error(`Mobile horizontal overflow detected: ${JSON.stringify(mobileOverflows)}`);
  }

  const domCspEvents = await page.evaluate(() => window.__cspEvents || []);
  await browser.close();

  console.log(
    'E2E_SUMMARY:',
    JSON.stringify({
      katexNodesInReceipt: katexCount,
      pngBytes: pngSize,
      shareHref,
      cspViolations: cspViolations.length + domCspEvents.length + rCspEvents.length,
      pageErrors: pageErrors.length,
      consoleErrors: consoleErrors.length,
    }),
  );

  if (cspViolations.length || domCspEvents.length || rCspEvents.length) {
    console.error('CSP VIOLATIONS:', { cspViolations, domCspEvents, rCspEvents });
    process.exit(1);
  }
  if (pageErrors.length || consoleErrors.length) {
    console.error('ERRORS:', { pageErrors, consoleErrors });
    process.exit(1);
  }
  console.log('ALL LIVE WORKERD + STRICT-CSP PLAYWRIGHT E2E CHECKS PASSED!');
} finally {
  child.kill('SIGTERM');
}
