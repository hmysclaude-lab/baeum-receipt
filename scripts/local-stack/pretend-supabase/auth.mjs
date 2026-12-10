import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';

/**
 * A pretend Supabase Auth (GoTrue): users, sessions, and the endpoints supabase-js and the Worker call.
 * Access tokens are JWT-shaped and signed with a key that exists only in this process; the server checks a token
 * by looking it up, so nothing here could ever be accepted by a real project.
 */

const b64url = (input) => Buffer.from(input).toString('base64url');
const iso = (ms = Date.now()) => new Date(ms).toISOString();

export class AuthError extends Error {
  constructor(status, errorCode, message) {
    super(message);
    this.status = status;
    this.body = { code: status, error_code: errorCode, msg: message };
  }
}

export function createAuth({ issuer }) {
  const signingKey = randomBytes(32);
  /** id → GoTrue user record */
  const users = new Map();
  /** access token → { userId, sessionId, exp (s) } */
  const accessTokens = new Map();
  /** refresh token → { userId, sessionId } */
  const refreshTokens = new Map();
  /** PKCE: flow id → { redirectTo, challenge, method };  code → { userId, challenge, method } */
  const flows = new Map();
  const codes = new Map();

  function addUser({ id = randomUUID(), email, name = null, role = null, provider = 'google', confirmed = true, appMetadata = {}, createdAt = iso() } = {}) {
    const address = String(email || '').trim().toLowerCase();
    if (!address) throw new Error('addUser: email is required');
    if ([...users.values()].some((u) => u.email === address)) throw new Error(`addUser: ${address} already exists`);
    const identityData = { email: address, email_verified: confirmed, ...(name ? { full_name: name, name } : {}), sub: id };
    const user = {
      id,
      aud: 'authenticated',
      role: 'authenticated',
      email: address,
      email_confirmed_at: confirmed ? createdAt : null,
      phone: '',
      confirmed_at: confirmed ? createdAt : null,
      last_sign_in_at: null,
      app_metadata: { provider, providers: [provider], ...(role ? { role } : {}), ...appMetadata },
      user_metadata: { ...identityData },
      identities: [
        {
          identity_id: randomUUID(),
          id,
          user_id: id,
          identity_data: identityData,
          provider,
          last_sign_in_at: createdAt,
          created_at: createdAt,
          updated_at: createdAt,
          email: address,
        },
      ],
      created_at: createdAt,
      updated_at: createdAt,
      is_anonymous: false,
    };
    users.set(id, user);
    return structuredClone(user);
  }

  function findUser(idOrEmail) {
    const key = String(idOrEmail || '').trim().toLowerCase();
    return users.get(key) ?? [...users.values()].find((u) => u.email === key) ?? null;
  }

  function signJwt(payload) {
    const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const body = b64url(JSON.stringify(payload));
    const sig = createHmac('sha256', signingKey).update(`${head}.${body}`).digest('base64url');
    return `${head}.${body}.${sig}`;
  }

  /** A session as supabase-js stores it (and as `/token` answers). `ttlSeconds` is the access token's life. */
  function createSession(idOrEmail, { ttlSeconds = 3600, sessionId = randomUUID() } = {}) {
    const user = findUser(idOrEmail);
    if (!user) throw new Error(`createSession: no user ${idOrEmail}`);
    const now = Math.floor(Date.now() / 1000);
    const exp = now + ttlSeconds;
    user.last_sign_in_at = iso();
    const accessToken = signJwt({
      iss: issuer,
      sub: user.id,
      aud: 'authenticated',
      exp,
      iat: now,
      email: user.email,
      phone: '',
      app_metadata: user.app_metadata,
      user_metadata: user.user_metadata,
      role: 'authenticated',
      aal: 'aal1',
      amr: [{ method: 'oauth', timestamp: now }],
      session_id: sessionId,
      is_anonymous: false,
      jti: randomUUID(), // two tokens made in the same second are still two tokens
    });
    const refreshToken = randomBytes(9).toString('base64url');
    accessTokens.set(accessToken, { userId: user.id, sessionId, exp });
    refreshTokens.set(refreshToken, { userId: user.id, sessionId });
    return {
      access_token: accessToken,
      token_type: 'bearer',
      expires_in: ttlSeconds,
      expires_at: exp,
      refresh_token: refreshToken,
      user: structuredClone(user),
    };
  }

  /** Who a bearer token is: `{ user }`, or `{ reason }` when it is unknown, expired or signed out. */
  function resolveAccessToken(token) {
    const entry = accessTokens.get(String(token || ''));
    if (!entry) return { reason: 'unknown' };
    if (entry.exp * 1000 <= Date.now()) return { reason: 'expired' };
    const user = users.get(entry.userId);
    return user ? { user, sessionId: entry.sessionId } : { reason: 'unknown' };
  }

  function refresh(refreshToken) {
    const entry = refreshTokens.get(String(refreshToken || ''));
    if (!entry || !users.has(entry.userId)) {
      throw new AuthError(400, 'refresh_token_not_found', 'Invalid Refresh Token: Refresh Token Not Found');
    }
    refreshTokens.delete(refreshToken); // rotation: each refresh token works once
    return createSession(entry.userId, { sessionId: entry.sessionId });
  }

  function signOut(token, scope = 'global') {
    const found = resolveAccessToken(token);
    if (!found.user) return;
    const drop = (map) => {
      for (const [key, entry] of map) {
        const mine = entry.userId === found.user.id;
        const same = entry.sessionId === found.sessionId;
        if (mine && (scope === 'global' || (scope === 'local' && same) || (scope === 'others' && !same))) map.delete(key);
      }
    };
    drop(accessTokens);
    drop(refreshTokens);
  }

  /* -------------------------------------------------------------- PKCE (the 「Google 로그인」 button) */

  function startFlow({ redirectTo, challenge, method }) {
    const id = randomUUID();
    flows.set(id, { redirectTo, challenge, method: String(method || 'plain').toLowerCase() });
    return id;
  }

  /** The chosen account signs in: returns where to send the browser (`redirect_to?code=…`). */
  function finishFlow(flowId, userId) {
    const flow = flows.get(flowId);
    const user = users.get(userId);
    if (!flow || !user) throw new AuthError(404, 'flow_state_not_found', 'invalid flow state, no valid flow state found');
    flows.delete(flowId);
    const code = randomUUID();
    codes.set(code, { userId, challenge: flow.challenge, method: flow.method });
    const target = new URL(flow.redirectTo);
    target.searchParams.set('code', code);
    return target.toString();
  }

  function exchangeCode({ authCode, codeVerifier }) {
    const entry = codes.get(String(authCode || ''));
    if (!entry) throw new AuthError(404, 'flow_state_not_found', 'invalid flow state, no valid flow state found');
    codes.delete(authCode);
    const verifier = String(codeVerifier || '');
    const proved = entry.method === 's256' ? createHash('sha256').update(verifier).digest('base64url') : verifier;
    if (!entry.challenge || proved !== entry.challenge) {
      throw new AuthError(400, 'bad_code_verifier', 'code challenge does not match previously saved code verifier');
    }
    return createSession(entry.userId);
  }

  /* -------------------------------------------------------------- admin API (service role) */

  function adminUpdate(id, patch) {
    const user = users.get(id);
    if (!user) throw new AuthError(404, 'user_not_found', 'User not found');
    const merge = (target, incoming) => {
      for (const [key, value] of Object.entries(incoming)) {
        if (value === null) delete target[key]; // GoTrue: a null value removes the key
        else target[key] = value;
      }
    };
    if (patch && typeof patch.app_metadata === 'object' && patch.app_metadata) merge(user.app_metadata, patch.app_metadata);
    if (patch && typeof patch.user_metadata === 'object' && patch.user_metadata) merge(user.user_metadata, patch.user_metadata);
    user.updated_at = iso();
    return structuredClone(user);
  }

  return {
    users,
    addUser,
    findUser,
    createSession,
    resolveAccessToken,
    refresh,
    signOut,
    startFlow,
    finishFlow,
    exchangeCode,
    adminUpdate,
    /** For tests of the refresh path: makes every live access token of a user expire now. */
    expireAccessTokens(idOrEmail) {
      const user = findUser(idOrEmail);
      for (const entry of accessTokens.values()) if (user && entry.userId === user.id) entry.exp = 0;
    },
  };
}
