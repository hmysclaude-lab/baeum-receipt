import type { WorkerEnv } from './env.ts';
import { hasSupabaseConfig } from './auth.ts';
import { buildSecurityHeaders, jsonResponse } from './securityHeaders.ts';
import { handleAiRoute } from './routes/ai.ts';
import { handleSettingsRoute } from './routes/settings.ts';
import { handlePublicReceiptRoute, handleTeacherReceiptsRoute } from './routes/receipts.ts';
import { handlePhotosRoute, purgeExpiredPhotos } from './routes/photos.ts';

const PUBLIC_RECEIPT_PAGE_RE = /^\/r\/[a-f0-9]{32}$/i;
const LAST_SEGMENT_HAS_DOT_RE = /\/[^/]+\.[^/]+$/;

function matchPrefix(pathname: string, base: string): string | null {
  if (pathname === base) return '';
  if (pathname.startsWith(`${base}/`)) return pathname.slice(base.length);
  return null;
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    try {
      // 1. API Routes (strict prefix boundaries)
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        if (pathname === '/api/health' && request.method === 'GET') {
          return jsonResponse({
            ok: true,
            service: 'baeum-receipt',
            env: env.APP_ENV || 'dev',
            bindings: {
              supabase: hasSupabaseConfig(env),
              tier1Claude: Boolean(env.ANTHROPIC_API_KEY?.trim()),
              tier2Vertex: Boolean(env.GOOGLE_VERTEX_SA_KEY?.trim()),
              encryptionSecret: Boolean(env.KEY_ENCRYPTION_SECRET && env.KEY_ENCRYPTION_SECRET.length >= 16),
            },
          });
        }

        if (pathname === '/api/csp-report' && request.method === 'POST') {
          const cl = Number(request.headers.get('content-length') || '0');
          if (cl > 8_192) {
            return new Response(null, { status: 413, headers: { 'Cache-Control': 'no-store' } });
          }
          const rawText = await request.text().catch(() => '');
          if (rawText.length > 8_192) {
            return new Response(null, { status: 413, headers: { 'Cache-Control': 'no-store' } });
          }
          const text = rawText;
          try {
            const parsed = JSON.parse(text) as { 'csp-report'?: Record<string, unknown> };
            const rep = parsed?.['csp-report'] || {};
            console.warn('csp_violation', {
              violatedDirective: String(rep['violated-directive'] || ''),
              blockedUri: String(rep['blocked-uri'] || '').slice(0, 200),
              documentUri: String(rep['document-uri'] || '').slice(0, 200),
            });
          } catch {
            // ignore malformed csp report
          }
          return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
        }

        const aiSub = matchPrefix(pathname, '/api/ai');
        if (aiSub !== null) {
          return await handleAiRoute(request, env, aiSub || '/');
        }

        const settingsSub = matchPrefix(pathname, '/api/settings');
        if (settingsSub !== null) {
          return await handleSettingsRoute(request, env, settingsSub || '/');
        }

        if (pathname.startsWith('/api/public/receipts/')) {
          const token = pathname.slice('/api/public/receipts/'.length);
          return await handlePublicReceiptRoute(request, env, token);
        }

        const receiptsSub = matchPrefix(pathname, '/api/receipts');
        if (receiptsSub !== null) {
          return await handleTeacherReceiptsRoute(request, env, receiptsSub);
        }

        const photosSub = matchPrefix(pathname, '/api/photos');
        if (photosSub !== null) {
          return await handlePhotosRoute(request, env, photosSub);
        }

        return jsonResponse({ error: 'API 경로를 찾을 수 없습니다.' }, 404);
      }

      // 2. Non-API methods: only GET and HEAD are allowed
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Method Not Allowed', {
          status: 405,
          headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
        });
      }

      // 3. Canonicalize /index.html -> / so the shell never bypasses security headers
      if (pathname === '/index.html') {
        return Response.redirect(`${url.origin}/`, 308);
      }

      // 4. Static assets: any path whose last segment contains a dot fails closed with 404 (never falls back to SPA)
      if (LAST_SEGMENT_HAS_DOT_RE.test(pathname)) {
        const assetRes = await env.ASSETS.fetch(request);
        if (assetRes.status >= 400) {
          return new Response('Not Found', {
            status: 404,
            headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
          });
        }
        const headers = new Headers(assetRes.headers);
        headers.set('X-Content-Type-Options', 'nosniff');
        if (pathname.startsWith('/assets/')) {
          headers.set('Cache-Control', 'public, max-age=31536000, immutable');
        } else if (pathname.startsWith('/data/')) {
          headers.set('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
        }
        return new Response(assetRes.body, { status: assetRes.status, headers });
      }

      // 5. Explicit SPA route allowlist: `/`, `/privacy`, and `/r/<32hex>` ONLY (unknown routes fail closed with 404)
      const isPublicReceipt = PUBLIC_RECEIPT_PAGE_RE.test(pathname);
      const isPrivacyPage = pathname === '/privacy';
      if (pathname !== '/' && !isPublicReceipt && !isPrivacyPage) {
        return new Response('Not Found', {
          status: 404,
          headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
        });
      }

      const secHeaders = buildSecurityHeaders(env.SUPABASE_URL, { isPublicReceipt });
      const indexUrl = new URL('/index.html', url.origin);
      const indexRes = await env.ASSETS.fetch(new Request(indexUrl, { method: request.method }));
      if (indexRes.status >= 400) {
        return new Response('Not Found', {
          status: 404,
          headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
        });
      }
      const headers = new Headers(indexRes.headers);
      headers.set('Content-Type', 'text/html; charset=utf-8');
      headers.set('Cache-Control', isPublicReceipt ? 'no-store' : 'no-cache');
      for (const [k, v] of Object.entries(secHeaders)) headers.set(k, v);
      return new Response(indexRes.body, { status: indexRes.status, headers });
    } catch (err) {
      console.error('worker_unhandled_error', pathname, err);
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        return jsonResponse({ error: '서버 내부 오류가 발생했습니다.' }, 500);
      }
      return new Response('Internal Server Error', {
        status: 500,
        headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
      });
    }
  },

  async scheduled(_controller: ScheduledController, env: WorkerEnv, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        const result = await purgeExpiredPhotos(env);
        console.log('cron_cleanup_complete', result);
      })(),
    );
  },
};
