// Verifies a Cloudflare Access JWT (RS256 signature, exp, nbf, issuer, audience) against the team's published signing keys.
// ACCESS_AUD is one audience tag or a comma-separated list (one per Access application / hostname).

const KEYS_TTL_MS = 60 * 60 * 1000;
const KEYS_REFETCH_MS = 60 * 1000;
const FAILED_FETCH_BACKOFF_MS = 10 * 1000;
let keysCache = { at: 0, team: '', keys: null };
let lastFailure = { at: 0, team: '' };
let inflight = null;

const b64urlBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const b64urlJson = (s) => JSON.parse(new TextDecoder().decode(b64urlBytes(s)));

async function fetchSigningKeys(team) {
  try {
    const res = await fetch(`https://${team}/cdn-cgi/access/certs`);
    if (!res.ok) throw new Error(`certs fetch failed: ${res.status}`);
    const { keys } = await res.json();
    if (!Array.isArray(keys)) throw new Error('certs response has no keys');
    keysCache = { at: Date.now(), team, keys };
    // A success ends any backoff: only the most recent failed attempt may hold requests back.
    lastFailure = { at: 0, team: '' };
    return keys;
  } catch (err) {
    lastFailure = { at: Date.now(), team };
    throw err;
  }
}

// A kid the cache does not know (Cloudflare rotated its keys) forces one refetch, at most once a minute.
// After a failed fetch (error status, network error or a body without keys) no fetch is tried for 10 seconds, so an
// outage of the certs endpoint costs one request per isolate per 10 seconds, not one per visitor; verification fails
// closed meanwhile. Concurrent callers share one in-flight fetch per team, so a burst on a cold cache (or right after
// the cache expires) costs one request too, not one per visitor.
async function signingKeys(team, kid) {
  const age = Date.now() - keysCache.at;
  if (keysCache.keys && keysCache.team === team && age < KEYS_TTL_MS) {
    if (keysCache.keys.some((k) => k.kid === kid) || age < KEYS_REFETCH_MS) return keysCache.keys;
  }
  if (lastFailure.team === team && Date.now() - lastFailure.at < FAILED_FETCH_BACKOFF_MS) {
    throw new Error('certs fetch failed recently; backing off');
  }
  let entry = inflight;
  if (!entry || entry.team !== team) {
    const started = { team, promise: null };
    started.promise = fetchSigningKeys(team).finally(() => {
      if (inflight === started) inflight = null;
    });
    inflight = started;
    entry = started;
  }
  return entry.promise;
}

export async function verifyAccessJwt(token, { team, aud }) {
  const accepted = String(aud ?? '').split(',').map((a) => a.trim()).filter(Boolean);
  if (!team || !accepted.length || !token) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  try {
    const header = b64urlJson(parts[0]);
    const claims = b64urlJson(parts[1]);
    if (header.alg !== 'RS256') return false;
    // A kid must name a key: an absent or non-string kid would select nothing, or (worse) a cached key that has none.
    if (typeof header.kid !== 'string' || !header.kid) return false;
    const jwk = (await signingKeys(team, header.kid)).find((k) => k.kid === header.kid);
    if (!jwk) return false;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    if (!ok) return false;
    const now = Date.now() / 1000;
    if (typeof claims.exp !== 'number' || claims.exp <= now) return false;
    if (typeof claims.nbf === 'number' && claims.nbf > now) return false;
    if (claims.iss !== `https://${team}`) return false;
    return [].concat(claims.aud ?? []).some((a) => accepted.includes(a));
  } catch {
    return false;
  }
}
