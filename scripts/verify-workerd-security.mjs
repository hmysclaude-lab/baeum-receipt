#!/usr/bin/env node
/**
 * Real Cloudflare Workers (`workerd` via `wrangler dev --local`) runtime security & routing verifier.
 * Verifies every P0/P1 HTTP, auth, CSP, cache, and fail-closed contract against a live local Worker.
 */
import { spawn } from 'node:child_process';

const PORT = 8789;
const BASE = `http://127.0.0.1:${PORT}`;

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function waitForHealth(timeoutMs = 25_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return await r.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error('Timed out waiting for local wrangler dev server on /api/health');
}

async function runChecks() {
  const results = [];
  const check = async (name, fn) => {
    await fn();
    results.push(`PASS: ${name}`);
    console.log(`  ✓ ${name}`);
  };

  await check('GET /api/health -> 200 minimal public payload (no bindings/env leak)', async () => {
    const r = await fetch(`${BASE}/api/health`);
    assert(r.status === 200, `expected 200, got ${r.status}`);
    const body = await r.json();
    assert(body.ok === true && body.service === 'baeum-receipt', 'bad health body');
    assert(body.bindings === undefined && body.env === undefined, 'public /api/health must not disclose bindings/env');
    assert(r.headers.get('cache-control') === 'no-store', 'health missing no-store');
  });

  await check('GET / -> 200 HTML with strict CSP, HSTS (no preload), X-Frame-Options: DENY', async () => {
    const r = await fetch(`${BASE}/`);
    assert(r.status === 200, `expected 200, got ${r.status}`);
    const csp = r.headers.get('content-security-policy') || '';
    const hsts = r.headers.get('strict-transport-security') || '';
    assert(csp.includes("script-src 'self'"), 'missing script-src self');
    assert(!csp.includes("'unsafe-eval'"), 'CSP must NOT include unsafe-eval');
    assert(csp.includes('report-uri /api/csp-report'), 'missing CSP report-uri');
    assert(!csp.includes('connect-src') || !csp.split('connect-src')[1].split(';')[0].includes('jsdelivr'), 'jsdelivr should not be in connect-src');
    assert(hsts.includes('max-age=31536000') && !hsts.includes('preload'), 'HSTS should omit preload');
    assert(r.headers.get('x-frame-options') === 'DENY', 'missing X-Frame-Options: DENY');
    assert(r.headers.get('x-content-type-options') === 'nosniff', 'missing nosniff');
  });

  await check('GET /index.html -> 308 redirect to / (C1: never bypasses Worker security headers)', async () => {
    const r = await fetch(`${BASE}/index.html`, { redirect: 'manual' });
    assert(r.status === 308, `expected 308, got ${r.status}`);
    assert((r.headers.get('location') || '').endsWith('/'), 'bad redirect location');
  });

  await check('GET /K7M4P9, /r/K7M4P9 & /r/<32hex> -> 200 HTML with no-store, noindex, Referrer-Policy: no-referrer', async () => {
    for (const p of ['/K7M4P9', '/r/K7M4P9', '/r/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4']) {
      const r = await fetch(`${BASE}${p}`);
      assert(r.status === 200, `expected 200 for ${p}, got ${r.status}`);
      assert(r.headers.get('cache-control') === 'no-store', `expected no-store for ${p}, got ${r.headers.get('cache-control')}`);
      assert((r.headers.get('x-robots-tag') || '').includes('noindex'), `missing X-Robots-Tag noindex for ${p}`);
      assert(r.headers.get('referrer-policy') === 'no-referrer', `missing Referrer-Policy: no-referrer for ${p}`);
    }
  });

  await check('Fail-closed 404 on unknown SPA paths, 6-letter words without digits, & dot-paths (C4)', async () => {
    for (const p of ['/missing.js', '/data/nope.json', '/app.js.map', '/wp-login.php', '/unknown-route', '/assets', '/status', '/r/shorttoken']) {
      const r = await fetch(`${BASE}${p}`);
      assert(r.status === 404, `expected 404 for ${p}, got ${r.status}`);
      assert(r.headers.get('cache-control') === 'no-store', `expected no-store for 404 ${p}`);
    }
  });

  await check('POST / -> 405 Method Not Allowed (C4)', async () => {
    const r = await fetch(`${BASE}/`, { method: 'POST' });
    assert(r.status === 405, `expected 405, got ${r.status}`);
  });

  await check('Unauthenticated /api/ai/*, /api/photos, /api/receipts, /api/settings, /api/access, /api/admin/members -> 401 (A1-1)', async () => {
    const cases = [
      ['GET', '/api/ai/status'],
      ['POST', '/api/ai/scan'],
      ['POST', '/api/ai/express'],
      ['POST', '/api/ai/reconstruct'],
      ['POST', '/api/photos'],
      ['DELETE', '/api/photos/11111111-1111-4111-8111-111111111111'],
      ['POST', '/api/receipts'],
      ['PUT', '/api/settings/retention'],
      ['GET', '/api/access/status'],
      ['GET', '/api/admin/members'],
      ['POST', '/api/admin/members/11111111-1111-4111-8111-111111111111/approve'],
    ];
    for (const [method, p] of cases) {
      const r = await fetch(`${BASE}${p}`, {
        method,
        headers: method === 'GET' || method === 'DELETE' ? {} : { 'Content-Type': 'application/json' },
        body: method === 'GET' || method === 'DELETE' ? undefined : '{}',
      });
      assert(r.status === 401, `expected 401 for ${method} ${p}, got ${r.status}`);
    }
  });

  await check('Prefix boundary: /api/aiX -> 404 JSON (C9)', async () => {
    const r = await fetch(`${BASE}/api/aiX`);
    assert(r.status === 404, `expected 404, got ${r.status}`);
    assert((r.headers.get('content-type') || '').includes('application/json'), 'expected JSON 404');
  });

  await check('Invalid public receipt token -> 400 with noindex/no-referrer (A2-4)', async () => {
    const r = await fetch(`${BASE}/api/public/receipts/not-a-32hex-token`);
    assert(r.status === 400, `expected 400, got ${r.status}`);
    assert((r.headers.get('x-robots-tag') || '').includes('noindex'), 'missing noindex');
    assert(r.headers.get('referrer-policy') === 'no-referrer', 'missing no-referrer');
  });

  await check('POST /api/csp-report -> 204 valid, 415 bad content-type, 413 oversized (C3)', async () => {
    const r = await fetch(`${BASE}/api/csp-report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/csp-report' },
      body: JSON.stringify({ 'csp-report': { 'violated-directive': 'script-src', 'blocked-uri': 'eval' } }),
    });
    assert(r.status === 204, `expected 204, got ${r.status}`);
    const badCt = await fetch(`${BASE}/api/csp-report`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'hello',
    });
    assert(badCt.status === 415, `expected 415 for text/plain csp-report, got ${badCt.status}`);
    const big = await fetch(`${BASE}/api/csp-report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/csp-report' },
      body: 'a'.repeat(9000),
    });
    assert(big.status === 413, `expected 413 for oversized csp-report, got ${big.status}`);
  });

  await check('Static asset /data/curriculum-core.json & /icons/hsteps/h-human.png -> 200 with Cache-Control & nosniff', async () => {
    const r = await fetch(`${BASE}/data/curriculum-core.json`);
    assert(r.status === 200, `expected 200, got ${r.status}`);
    assert((r.headers.get('cache-control') || '').includes('max-age=3600'), `bad cache-control: ${r.headers.get('cache-control')}`);
    assert(r.headers.get('x-content-type-options') === 'nosniff', 'missing nosniff');

    const icon = await fetch(`${BASE}/icons/hsteps/h-human.png`);
    assert(icon.status === 200, `expected 200 for hsteps icon, got ${icon.status}`);
    assert((icon.headers.get('cache-control') || '').includes('max-age=86400'), `bad icon cache-control: ${icon.headers.get('cache-control')}`);
    assert(icon.headers.get('x-content-type-options') === 'nosniff', 'icon missing nosniff');

    // Shared caches (the re.atimath.app Vercel rewrite) must not serve one compressed body to every browser.
    for (const res of [r, icon]) {
      assert((res.headers.get('vary') || '').toLowerCase().includes('accept-encoding'), `missing Vary: Accept-Encoding on ${res.url}`);
      assert(res.headers.get('vercel-cdn-cache-control') === 'no-store', `missing Vercel-CDN-Cache-Control on ${res.url}`);
    }
  });

  console.log(`\nALL ${results.length} WORKERD SECURITY CHECKS PASSED!`);
}

const child = spawn(
  'npx',
  ['wrangler', 'dev', '--local', '--port', String(PORT), '--ip', '127.0.0.1'],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);

let stderrBuf = '';
child.stderr.on('data', (chunk) => {
  stderrBuf += chunk.toString();
});

try {
  await waitForHealth();
  await runChecks();
  child.kill('SIGTERM');
  process.exit(0);
} catch (err) {
  console.error('\nWORKERD SECURITY VERIFICATION FAILED:', err);
  if (stderrBuf) console.error('--- wrangler stderr ---\n', stderrBuf.slice(-1500));
  child.kill('SIGTERM');
  process.exit(1);
}
