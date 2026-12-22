export interface WorkerEnv {
  ASSETS: Fetcher;
  APP_ENV?: string;
  SUPABASE_URL?: string;
  SUPABASE_ANON_KEY?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  // Teacher authorization guard (prevents throwaway public signups from draining operator AI pool)
  ALLOWED_TEACHER_EMAILS?: string;
  // Master accounts by verified email (comma-separated). A confirmed sign-up with one of these
  // emails is approved as master immediately. Relies on Supabase "Confirm email" staying ON.
  MASTER_EMAILS?: string;
  // Tier 1: Operator Anthropic Console (free / promotional credits)
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_DEFAULT_MODEL?: string;
  // Tier 2: Operator hmysclaude Vertex AI SA (Gemini Neon XHigh)
  GOOGLE_VERTEX_SA_KEY?: string;
  GOOGLE_VERTEX_PROJECT?: string;
  VERTEX_LOCATION?: string;
  VERTEX_PRIMARY_MODEL?: string;
  VERTEX_THINKING_LEVEL?: string;
  VERTEX_FALLBACK_MODEL?: string;
  VERTEX_CREDITS_VALID_UNTIL?: string;
  // Cloud illustration fallback (Vertex AI Gemini Image, default gemini-nano-banana-3 @ global with fallback chain)
  VERTEX_IMAGE_MODEL?: string;
  VERTEX_IMAGE_LOCATION?: string;
  // Mac mini full-pipeline local worker shared secret (>= 32 chars). Off unless set.
  BAEUM_LOCAL_WORKER_SECRET?: string;
  // Claim wait before falling back to cloud Worker + Vertex Gemini Image (default 15000 ms)
  LOCAL_WORKER_CLAIM_TIMEOUT_MS?: string;
  // Voice input (worker/voice/config.ts): live captions model/location, final transcript model, max seconds
  VERTEX_LIVE_MODEL?: string;
  VERTEX_LIVE_LOCATION?: string;
  VERTEX_TRANSCRIBE_MODEL?: string;
  VOICE_MAX_SECONDS?: string;
  // Tier 3: Personal API key HKDF + AES-256-GCM encryption master secret (>= 16 chars)
  KEY_ENCRYPTION_SECRET?: string;
  // Shared with the atimath-re-web proxy (>= 32 chars): lets rate limits see the real visitor address
  EDGE_CLIENT_IP_KEY?: string;
  // Public short-link origin for student receipts & QR codes (e.g. https://re.atimath.app)
  PUBLIC_RECEIPT_ORIGIN?: string;
  // Live solution pads: one Durable Object room per receipt (worker/live/receiptRoom.ts)
  RECEIPT_ROOM?: DurableObjectNamespace;
  AI_JOBS?: DurableObjectNamespace;
  /** Local browser-test provider. Accepted only in local-stack with a loopback destination. */
  LOCAL_AI_FIXTURE_URL?: string;
  // ATIMATH 탐구 link (worker/ati/config.ts, docs/integration/ATI-BAEUM-LINK-v1.md). Off unless
  // ATI_LINK_ENABLED is "1" AND the shared secret (same value as ATIMATH's Edge secret) is set.
  ATI_LINK_ENABLED?: string;
  ATI_BAEUM_LINK_SECRET?: string;
  ATI_LINK_ENDPOINT?: string;
  // Quotas & photo retention
  OPERATOR_DAILY_CLAUDE_LIMIT?: string;
  OPERATOR_DAILY_VERTEX_LIMIT?: string;
  TEACHER_DAILY_FREE_LIMIT?: string;
  DEFAULT_PHOTO_RETENTION_DAYS?: string;
}

export function intEnv(val: string | undefined, fallback: number, min = 0, max = 100000): number {
  const n = Number.parseInt(String(val ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}
