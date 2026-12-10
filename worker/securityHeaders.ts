export interface SecurityHeaderOptions {
  isPublicReceipt?: boolean;
  /** ws(s):// origin of this Worker for live solution pads (pages served via re.atimath.app connect here directly). */
  liveSocketOrigin?: string;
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
  if (options.liveSocketOrigin && /^wss?:\/\/[A-Za-z0-9.:-]+$/.test(options.liveSocketOrigin)) {
    connectSrc.push(options.liveSocketOrigin);
  }

  const imgSrc = ["'self'", 'data:', 'blob:'];
  if (supaOrigin) imgSrc.push(supaOrigin);

  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/",
    "font-src 'self' data: https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/",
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
    // Microphone only on teacher pages (voice input); student receipt pages keep it blocked.
    'Permissions-Policy': `camera=(self), microphone=${options.isPublicReceipt ? '()' : '(self)'}, geolocation=()`,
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

/**
 * Redacts public receipt share tokens (both 6-char short codes and legacy 32-hex tokens)
 * from paths and URIs before logging.
 */
export function redactPublicTokens(input: string): string {
  return String(input ?? '')
    .replace(/\/(r|api\/public\/receipts)\/([a-f0-9]{32}|(?=.*[2-9])[23456789A-HJ-NP-Z]{6})(?=$|[/?#])/gi, '/$1/[redacted]')
    .replace(/(^|https?:\/\/[^/\s]+)\/((?=.*[2-9])[23456789A-HJ-NP-Z]{6})(?=$|[?#])/gi, '$1/[redacted]');
}

/**
 * Streams a request body up to `maxBytes` UTF-8 bytes, rejecting early on both
 * declared Content-Length and chunked transfer streams so oversized bodies are never fully buffered.
 * Returns `{ ok: true, text }` or `{ ok: false, reason: 'too_large' }`.
 */
export async function readBodyCapped(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; reason: 'too_large' }> {
  const clHeader = request.headers.get('content-length');
  if (clHeader !== null) {
    const cl = Number(clHeader);
    if (Number.isFinite(cl) && cl > maxBytes) {
      return { ok: false, reason: 'too_large' };
    }
  }
  if (!request.body) {
    return { ok: true, text: '' };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: 'too_large' };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}
