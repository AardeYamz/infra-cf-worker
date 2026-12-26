// Verifies a Cloudflare Access JWT (RS256 signature, exp, nbf, issuer, audience) against the team's published signing
// keys, using jose. aud is one audience tag or a comma-separated list; audiencesFor picks them for a URL from ACCESS_AUD.
import {
  createRemoteJWKSet,
  customFetch,
  decodeProtectedHeader,
  jwtVerify,
} from "jose";

const KEYS_TTL_MS = 60 * 60 * 1000;
const KEYS_REFETCH_MS = 60 * 1000;
const FAILED_FETCH_BACKOFF_MS = 10 * 1000;
const keySets = new Map(); // team -> jose remote key set, kept at module scope so its cache outlives a request

// jose caches the keys and refetches on an unknown kid (at most once a minute here), but retries a failed fetch on the
// very next request. This fetch adds the back-off: after a failed fetch (error status, network error or a body without
// keys) no fetch is tried for 10 seconds, so an outage of the certs endpoint costs one request per isolate per 10
// seconds, not one per visitor; verification fails closed meanwhile.
function backoffFetch() {
  let failedAt = -Infinity;
  return async (url, init) => {
    if (Date.now() - failedAt < FAILED_FETCH_BACKOFF_MS)
      throw new Error("certs fetch failed recently; backing off");
    try {
      const res = await fetch(url, init);
      if (res.status !== 200)
        throw new Error(`certs fetch failed: ${res.status}`);
      const body = await res.json();
      if (!Array.isArray(body?.keys))
        throw new Error("certs response has no keys");
      return new Response(JSON.stringify(body), {
        headers: { "Content-Type": "application/json" },
      });
    } catch (err) {
      failedAt = Date.now();
      throw err;
    }
  };
}

function keySet(team) {
  let set = keySets.get(team);
  if (!set) {
    set = createRemoteJWKSet(new URL(`https://${team}/cdn-cgi/access/certs`), {
      cacheMaxAge: KEYS_TTL_MS,
      cooldownDuration: KEYS_REFETCH_MS,
      [customFetch]: backoffFetch(),
    });
    keySets.set(team, set);
  }
  return set;
}

// An ACCESS_AUD entry is "<aud>" (accepted on every path) or "<aud>@<host>/<path>", the destination of the Access app
// that issued it. As at Access's edge, the most specific destination covering a URL wins and nothing is inherited from
// the ones above it: the result lists only its audiences. No entry covering the URL gives "", which refuses.
export function audiencesFor(value, url) {
  const { hostname, pathname } = new URL(url);
  const entries = String(value ?? "")
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean)
    .map((e) => {
      const at = e.indexOf("@");
      if (at < 0) return { aud: e, host: null, path: "" };
      const [host, ...parts] = e.slice(at + 1).split("/");
      const path = parts.filter(Boolean).join("/");
      return { aud: e.slice(0, at), host, path: path && `/${path}` };
    });
  if (entries.every((e) => e.host === null))
    return entries.map((e) => e.aud).join(",");
  // An encoded slash or backslash, or an empty segment, could match one app here and name another app's file in the
  // asset layer.
  if (/%2f|%5c|\/\//i.test(pathname)) return "";
  const covering = entries.filter(
    (e) =>
      e.host === null ||
      (e.host === hostname &&
        (pathname === e.path || pathname.startsWith(`${e.path}/`))),
  );
  const rank = (e) => (e.host === null ? -1 : e.path.length);
  const best = Math.max(...covering.map(rank));
  return covering
    .filter((e) => rank(e) === best)
    .map((e) => e.aud)
    .join(",");
}

export async function verifyAccessJwt(token, { team, aud }) {
  const accepted = String(aud ?? "")
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);
  if (!team || !accepted.length || !token) return false;
  try {
    // A kid must name a key: jose would otherwise try the one key in the set when there is only one.
    const { kid } = decodeProtectedHeader(token);
    if (typeof kid !== "string" || !kid) return false;
    await jwtVerify(token, keySet(team), {
      algorithms: ["RS256"],
      issuer: `https://${team}`,
      audience: accepted,
    });
    return true;
  } catch {
    return false;
  }
}
