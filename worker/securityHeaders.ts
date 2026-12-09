export interface SecurityHeaderOptions {
  isPublicReceipt?: boolean;
}

export function buildSecurityHeaders(
  supabaseUrl?: string,
  options: SecurityHeaderOptions = {},
): Record<string, string> {
  let supaOrigin = '';
  let supaWssOrigin = '';
  if (supabaseUrl) {
    try {
      const parsed = new URL(supabaseUrl);
      supaOrigin = parsed.origin;
      supaWssOrigin = parsed.protocol === 'https:' ? `wss://${parsed.host}` : `ws://${parsed.host}`;
    } catch {
      console.error('invalid_supabase_url_in_csp');
    }
  }

  const connectSrc = ["'self'"];
  if (supaOrigin) connectSrc.push(supaOrigin);
  if (supaWssOrigin) connectSrc.push(supaWssOrigin);

  const imgSrc = ["'self'", 'data:', 'blob:'];
  if (supaOrigin) imgSrc.push(supaOrigin);

  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
    "font-src 'self' data: https://cdn.jsdelivr.net",
    `img-src ${imgSrc.join(' ')}`,
    `connect-src ${connectSrc.join(' ')}`,
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
    'report-uri /api/csp-report',
  ].join('; ');

  const headers: Record<string, string> = {
    'Content-Security-Policy': csp,
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': options.isPublicReceipt ? 'no-referrer' : 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
  };

  if (options.isPublicReceipt) {
    headers['Cache-Control'] = 'no-store';
    headers['X-Robots-Tag'] = 'noindex, nofollow, noarchive';
  }

  return headers;
}

export function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(extraHeaders || {}),
    },
  });
}
