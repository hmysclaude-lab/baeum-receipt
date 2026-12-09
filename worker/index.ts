import type { WorkerEnv } from './env.ts';
import { buildSecurityHeaders, jsonResponse } from './securityHeaders.ts';
import { handleAiRoute } from './routes/ai.ts';
import { handleSettingsRoute } from './routes/settings.ts';
import { handlePublicReceiptRoute, handleTeacherReceiptsRoute } from './routes/receipts.ts';
import { handlePhotosRoute, purgeExpiredPhotos } from './routes/photos.ts';

const STATIC_EXT = /\.(?:js|mjs|css|png|jpg|jpeg|gif|webp|avif|svg|ico|woff|woff2|ttf|json|txt|xml|wasm)$/i;

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    // 1. API Routes
    if (pathname.startsWith('/api/')) {
      if (pathname === '/api/health') {
        return jsonResponse({ ok: true, service: 'baeum-receipt', env: env.APP_ENV || 'dev' });
      }
      if (pathname.startsWith('/api/ai')) {
        return handleAiRoute(request, env, pathname.slice('/api/ai'.length) || '/');
      }
      if (pathname.startsWith('/api/settings')) {
        return handleSettingsRoute(request, env, pathname.slice('/api/settings'.length) || '/');
      }
      if (pathname.startsWith('/api/public/receipts/')) {
        const token = pathname.slice('/api/public/receipts/'.length);
        return handlePublicReceiptRoute(request, env, token);
      }
      if (pathname.startsWith('/api/receipts')) {
        return handleTeacherReceiptsRoute(request, env, pathname.slice('/api/receipts'.length));
      }
      if (pathname.startsWith('/api/photos')) {
        return handlePhotosRoute(request, env, pathname.slice('/api/photos'.length));
      }
      return jsonResponse({ error: 'API 경로를 찾을 수 없습니다.' }, 404);
    }

    // 2. Static assets & SPA fallback (including `/r/:token` public receipt route)
    const secHeaders = buildSecurityHeaders(env.SUPABASE_URL);

    if (STATIC_EXT.test(pathname)) {
      const assetRes = await env.ASSETS.fetch(request);
      if (!assetRes.ok) {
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

    // Serve SPA index.html with strict security headers
    const indexUrl = new URL('/index.html', url.origin);
    const indexRes = await env.ASSETS.fetch(new Request(indexUrl, { method: 'GET' }));
    const headers = new Headers(indexRes.headers);
    headers.set('Content-Type', 'text/html; charset=utf-8');
    headers.set('Cache-Control', 'no-cache');
    for (const [k, v] of Object.entries(secHeaders)) headers.set(k, v);
    return new Response(indexRes.body, { status: indexRes.status, headers });
  },

  async scheduled(_controller: ScheduledController, env: WorkerEnv, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(purgeExpiredPhotos(env));
  },
};
