import { createPublicKey, verify as cryptoVerify } from 'node:crypto';

/**
 * Verify Tunnus access tokens in a resource server (a service that receives them). Zero
 * dependencies. Checks: RS256 signature against the issuer's JWKS (cached, refreshed once on an
 * unknown `kid`), `iss`, `aud`, `exp`/`nbf` with clock skew, and the required scope.
 *
 *   const verify = createTokenVerifier({ issuer, audience: 'https://.../api/v1/stt', scope: 'stt:use' });
 *   const r = await verify(bearer);        // { ok: true, clientId, sub, scopes, claims } or { ok: false, reason }
 */

/** @param {string} segment */
function decodeJsonSegment(segment) {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
}

/**
 * @param {any[]} keys
 * @param {unknown} kid
 */
function findJwk(keys, kid) {
  if (!Array.isArray(keys)) return undefined;
  if (typeof kid === 'string' && kid) return keys.find((k) => k?.kid === kid && k.kty === 'RSA');
  return keys.find((k) => k?.kty === 'RSA');
}

/**
 * @param {{
 *   token: string,
 *   issuer: string,
 *   audience: string,
 *   scope?: string | string[],
 *   getJwks: (forceRefresh?: boolean) => Promise<{ keys: any[] }>,
 *   now?: () => number,
 *   skewSeconds?: number,
 * }} opts
 * @returns {Promise<{ ok: true, sub: string, clientId: string, scopes: string[], claims: Record<string, any> } | { ok: false, reason: string }>}
 */
export async function verifyAccessToken({
  token,
  issuer,
  audience,
  scope,
  getJwks,
  now = () => Math.floor(Date.now() / 1000),
  skewSeconds = 30,
}) {
  const parts = typeof token === 'string' ? token.split('.') : [];
  if (parts.length !== 3 || parts.some((p) => !p)) return { ok: false, reason: 'malformed' };
  /** @type {any} */
  let header;
  /** @type {any} */
  let claims;
  try {
    header = decodeJsonSegment(parts[0]);
    claims = decodeJsonSegment(parts[1]);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (header?.alg !== 'RS256') return { ok: false, reason: 'unsupported_alg' };
  if (!claims || typeof claims !== 'object') return { ok: false, reason: 'malformed' };

  let jwk = findJwk((await getJwks(false))?.keys, header.kid);
  if (!jwk) jwk = findJwk((await getJwks(true))?.keys, header.kid);
  if (!jwk) return { ok: false, reason: 'unknown_key' };
  try {
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    const ok = cryptoVerify(
      'RSA-SHA256',
      Buffer.from(`${parts[0]}.${parts[1]}`),
      key,
      Buffer.from(parts[2], 'base64url'),
    );
    if (!ok) return { ok: false, reason: 'bad_signature' };
  } catch {
    return { ok: false, reason: 'bad_signature' };
  }

  const ts = now();
  if (typeof claims.exp !== 'number' || claims.exp + skewSeconds <= ts) {
    return { ok: false, reason: 'expired' };
  }
  if (typeof claims.nbf === 'number' && claims.nbf - skewSeconds > ts) {
    return { ok: false, reason: 'not_active' };
  }
  if (claims.iss !== issuer) return { ok: false, reason: 'bad_issuer' };
  const aud = claims.aud;
  if (!(aud === audience || (Array.isArray(aud) && aud.includes(audience)))) {
    return { ok: false, reason: 'bad_audience' };
  }
  const scopes = typeof claims.scope === 'string' ? claims.scope.split(/\s+/).filter(Boolean) : [];
  const required = scope === undefined ? [] : Array.isArray(scope) ? scope : [scope];
  if (!required.every((sc) => scopes.includes(sc))) return { ok: false, reason: 'missing_scope' };
  const clientId = typeof claims.client_id === 'string' ? claims.client_id : '';
  const sub = typeof claims.sub === 'string' && claims.sub ? claims.sub : clientId;
  if (!sub) return { ok: false, reason: 'missing_sub' };
  return { ok: true, sub, clientId, scopes, claims };
}

/**
 * A verifier with a cached JWKS (default 5 minutes; one forced refresh for an unknown `kid`).
 * `jwksUrl` defaults to `<issuer>/jwks`.
 * @param {{
 *   issuer: string,
 *   audience: string,
 *   scope?: string | string[],
 *   jwksUrl?: string,
 *   fetch?: typeof globalThis.fetch,
 *   cacheMs?: number,
 *   now?: () => number,
 *   skewSeconds?: number,
 * }} opts
 */
export function createTokenVerifier({
  issuer,
  audience,
  scope,
  jwksUrl,
  cacheMs = 300_000,
  ...rest
}) {
  const doFetch = rest.fetch ?? globalThis.fetch;
  const url = jwksUrl ?? `${issuer.replace(/\/+$/, '')}/jwks`;
  /** @type {{ keys: any[] } | undefined} */
  let cached;
  let fetchedAt = 0;
  /** @type {Promise<{ keys: any[] }> | undefined} */
  let pending;

  /** @param {boolean} [force] */
  async function getJwks(force = false) {
    if (!force && cached && Date.now() - fetchedAt < cacheMs) return cached;
    // A forced refresh is limited to one per 10 seconds so a flood of bad kids cannot hammer Tunnus.
    if (force && cached && Date.now() - fetchedAt < 10_000) return cached;
    pending ??= (async () => {
      const res = await doFetch(url, { headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(`jwks fetch failed: ${res.status}`);
      return /** @type {{ keys: any[] }} */ (await res.json());
    })().finally(() => {
      pending = undefined;
    });
    cached = await pending;
    fetchedAt = Date.now();
    return cached;
  }

  return (/** @type {string} */ token) =>
    verifyAccessToken({
      token,
      issuer,
      audience,
      scope,
      getJwks,
      now: rest.now,
      skewSeconds: rest.skewSeconds,
    });
}
