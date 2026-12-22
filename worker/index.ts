import type { WorkerEnv } from './env.ts';
import { checkRateLimit, clientIpFromRequest, hasSupabaseConfig, verifyTeacherAuth, withTrustedClientIp } from './auth.ts';
import { buildSecurityHeaders, jsonResponse, readBodyCapped, redactPublicTokens } from './securityHeaders.ts';
import { handleAiJobsRoute } from './routes/aiJobs.ts';
import { handleAiRoute } from './routes/ai.ts';
import { sweepAbandonedReservations } from './ai/waterfall.ts';
import { handleSettingsRoute } from './routes/settings.ts';
import { handleAccessRoute, handleAdminMembersRoute } from './routes/members.ts';
import { handlePublicReceiptRoute, handleTeacherReceiptsRoute, normalizeReceiptToken } from './routes/receipts.ts';
import { handlePublicLiveRoute, handleTeacherLiveSocket, purgeStaleLiveSolutions } from './routes/live.ts';
import { handleCasesRoute } from './routes/cases.ts';
import { handlePhotosRoute, purgeExpiredPhotos } from './routes/photos.ts';
import { handleIllustrationsRoute } from './routes/illustrations.ts';
import { handleLocalWorkerRoute } from './routes/localWorker.ts';
import { handleVoiceLiveSocket, handleVoiceRoute } from './routes/voice.ts';
import { handleAtiIntegrationRoute, handlePublicAtiOpen, sweepAtiLinks } from './routes/ati.ts';

export { sweepAbandonedReservations };
export { TeacherAiJobs } from './ai/jobs.ts';
export { ReceiptRoom } from './live/receiptRoom.ts';

const TEACHER_LIVE_SOCKET_RE = /^\/api\/receipts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/live$/i;

const PUBLIC_RECEIPT_PAGE_RE =
  /^\/(?:r\/(?:[a-f0-9]{32}|(?=.*[2-9])[23456789A-HJ-NP-Z]{6})|(?=.*[2-9])[23456789A-HJ-NP-Z]{6})$/i;
const LAST_SEGMENT_HAS_DOT_RE = /\/[^/]+\.[^/]+$/;

function matchPrefix(pathname: string, base: string): string | null {
  if (pathname === base) return '';
  if (pathname.startsWith(`${base}/`)) return pathname.slice(base.length);
  return null;
}

export default {
  async fetch(incoming: Request, env: WorkerEnv, ctx?: ExecutionContext): Promise<Response> {
    const request = await withTrustedClientIp(incoming, env);
    const url = new URL(request.url);
    const { pathname } = url;

    try {
      // 1. API Routes (strict prefix boundaries)
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        if (pathname === '/api/health' && request.method === 'GET') {
          let masterDetail: Record<string, unknown> | null = null;
          if (request.headers.has('Authorization')) {
            const user = await verifyTeacherAuth(request, env).catch(() => null);
            if (user?.role === 'master') {
              masterDetail = {
                env: env.APP_ENV || 'dev',
                bindings: {
                  supabase: hasSupabaseConfig(env),
                  tier1Claude: Boolean(env.ANTHROPIC_API_KEY?.trim()),
                  tier2Vertex: Boolean(env.GOOGLE_VERTEX_SA_KEY?.trim()),
                  encryptionSecret: Boolean(env.KEY_ENCRYPTION_SECRET && env.KEY_ENCRYPTION_SECRET.length >= 16),
                },
              };
            }
          }
          return jsonResponse({
            ok: true,
            service: 'baeum-receipt',
            ...(masterDetail || {}),
          });
        }

        if (pathname === '/api/csp-report' && request.method === 'POST') {
          const ip = clientIpFromRequest(request);
          if (!checkRateLimit(`csp:${ip}`, 20, 60_000)) {
            return new Response(null, { status: 429, headers: { 'Cache-Control': 'no-store' } });
          }
          const ct = (request.headers.get('content-type') || '').toLowerCase();
          if (
            !ct.includes('application/csp-report') &&
            !ct.includes('application/reports+json') &&
            !ct.includes('application/json')
          ) {
            return new Response(null, { status: 415, headers: { 'Cache-Control': 'no-store' } });
          }
          const bodyRes = await readBodyCapped(request, 8_192);
          if (!bodyRes.ok) {
            return new Response(null, { status: 413, headers: { 'Cache-Control': 'no-store' } });
          }
          try {
            const parsed = JSON.parse(bodyRes.text) as { 'csp-report'?: Record<string, unknown> };
            const rep = parsed?.['csp-report'] || {};
            console.warn('csp_violation', {
              violatedDirective: String(rep['violated-directive'] || '').slice(0, 200),
              blockedUri: redactPublicTokens(String(rep['blocked-uri'] || '')).slice(0, 200),
              documentUri: redactPublicTokens(String(rep['document-uri'] || '')).slice(0, 200),
            });
          } catch {
            // ignore malformed csp report
          }
          return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
        }

        const jobsSub = matchPrefix(pathname, '/api/ai/jobs');
        if (jobsSub !== null) {
          const result = await handleAiJobsRoute(request, env, jobsSub);
          const headers = new Headers(result.headers);
          headers.set('Cache-Control', 'private, no-store');
          return new Response(result.body, {status:result.status,headers});
        }

        const aiSub = matchPrefix(pathname, '/api/ai');
        if (aiSub !== null) {
          return await handleAiRoute(request, env, aiSub || '/', ctx ? (p) => ctx.waitUntil(p) : undefined);
        }

        const settingsSub = matchPrefix(pathname, '/api/settings');
        if (settingsSub !== null) {
          return await handleSettingsRoute(request, env, settingsSub || '/');
        }

        const accessSub = matchPrefix(pathname, '/api/access');
        if (accessSub !== null) {
          return await handleAccessRoute(request, env, accessSub || '/');
        }

        const adminMembersSub = matchPrefix(pathname, '/api/admin/members');
        if (adminMembersSub !== null) {
          return await handleAdminMembersRoute(request, env, adminMembersSub);
        }

        if (pathname.startsWith('/api/integrations/ati/')) {
          // ATIMATH → 배움잇다, server to server: authenticated by the request signature, never by a login.
          return await handleAtiIntegrationRoute(request, env);
        }

        if (pathname.startsWith('/api/public/receipts/')) {
          const rest = pathname.slice('/api/public/receipts/'.length);
          if (rest.endsWith('/ati/open')) {
            const atiToken = normalizeReceiptToken(rest.slice(0, -'/ati/open'.length));
            if (!atiToken) return jsonResponse({ error: '유효하지 않은 영수증 링크입니다.' }, 400);
            return await handlePublicAtiOpen(request, env, atiToken);
          }
          if (rest.endsWith('/live')) {
            const liveToken = normalizeReceiptToken(rest.slice(0, -'/live'.length));
            if (!liveToken) return jsonResponse({ error: '유효하지 않은 영수증 링크입니다.' }, 400);
            return await handlePublicLiveRoute(request, env, liveToken);
          }
          return await handlePublicReceiptRoute(request, env, rest);
        }

        const teacherSocket = TEACHER_LIVE_SOCKET_RE.exec(pathname);
        if (teacherSocket) {
          // WebSockets carry no Authorization header: a 60 s ticket from /live/ticket authenticates instead.
          return await handleTeacherLiveSocket(request, env, teacherSocket[1]);
        }

        const receiptsSub = matchPrefix(pathname, '/api/receipts');
        if (receiptsSub !== null) {
          return await handleTeacherReceiptsRoute(request, env, receiptsSub);
        }

        const casesSub = matchPrefix(pathname, '/api/cases');
        if (casesSub !== null) {
          return await handleCasesRoute(request, env, casesSub);
        }

        if (pathname === '/api/voice/live') {
          // Voice caption socket: a 60 s ticket from /api/voice/ticket authenticates (no Authorization on sockets).
          return await handleVoiceLiveSocket(request, env, ctx ? (p) => ctx.waitUntil(p) : undefined);
        }
        const voiceSub = matchPrefix(pathname, '/api/voice');
        if (voiceSub !== null) {
          return await handleVoiceRoute(request, env, voiceSub || '/', ctx ? (p) => ctx.waitUntil(p) : undefined);
        }

        const photosSub = matchPrefix(pathname, '/api/photos');
        if (photosSub !== null) {
          return await handlePhotosRoute(request, env, photosSub);
        }

        const illustrationsSub = matchPrefix(pathname, '/api/illustrations');
        if (illustrationsSub !== null) {
          return await handleIllustrationsRoute(request, env, illustrationsSub);
        }

        const localWorkerSub = matchPrefix(pathname, '/api/local-worker');
        if (localWorkerSub !== null) {
          return await handleLocalWorkerRoute(request, env, localWorkerSub);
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
        } else if (pathname.startsWith('/icons/')) {
          headers.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
        }
        // Cloudflare negotiates zstd/br/gzip per browser. re.atimath.app is a Vercel rewrite whose CDN stored one
        // compressed body per URL and served it to every browser (Safari has no zstd → blank page). Keep shared
        // caches out of it: browsers still cache per Cache-Control, Vercel's CDN does not cache these at all.
        headers.append('Vary', 'Accept-Encoding');
        headers.set('Vercel-CDN-Cache-Control', 'no-store');
        return new Response(assetRes.body, { status: assetRes.status, headers });
      }

      // 5. Explicit SPA route allowlist: `/`, `/privacy`, `/updates`, `/<6-char-code>`, and `/r/<token>` ONLY
      //    (unknown routes fail closed with 404). `/updates` is 7 letters, so it can never be a 6-character code.
      const isPublicReceipt = PUBLIC_RECEIPT_PAGE_RE.test(pathname);
      const isStaticInfoPage = pathname === '/privacy' || pathname === '/updates';
      if (pathname !== '/' && !isPublicReceipt && !isStaticInfoPage) {
        return new Response('Not Found', {
          status: 404,
          headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
        });
      }

      const secHeaders = buildSecurityHeaders(env.SUPABASE_URL, {
        isPublicReceipt,
        liveSocketOrigin: `${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}`,
      });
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
      console.error('worker_unhandled_error', redactPublicTokens(pathname), err);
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
        const swept = await sweepAbandonedReservations(env);
        const liveReceiptsPurged = await purgeStaleLiveSolutions(env);
        // ATIMATH link (no-op while the feature is off): close runs whose receipts have all ended.
        const atiLinksClosed = await sweepAtiLinks(env).catch(() => 0);
        console.log('cron_cleanup_complete', { ...result, abandonedReservationsSwept: swept, liveReceiptsPurged, atiLinksClosed });
      })(),
    );
  },
};
