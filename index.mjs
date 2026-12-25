// A Worker that serves static assets only to requests carrying a valid Cloudflare Access JWT.
// Access already gates the route; this is the second lock, so a misconfigured route or a turned-on workers.dev URL
// cannot expose the site. Fails closed: if ACCESS_AUD or ACCESS_TEAM_DOMAIN is missing, every request is refused.
//
//   import { createWorker } from '@aardeyamz/infra-cf-worker';
//   export default createWorker();
import { verifyAccessJwt } from "./access.mjs";

export { verifyAccessJwt };

// Matches <page>/pr-<n>/... and <page>/pull/<n>/... where <page> is one path segment (/app/pr-3/, /app/pull/3/). A project whose page lives deeper
// (/docs/2026/guide/pr-3/) passes its own: createWorker({ previewRoot: /^(\/.+?)\/pr-\d+(?:\/|$)/ }) (capture 1 is <page>, the match is the preview).
export const SINGLE_SEGMENT_PREVIEW = /^(\/[^/]+)\/(?:pr-|pull\/)\d+(?:\/|$)/;

export function createWorker({ previewRoot = SINGLE_SEGMENT_PREVIEW } = {}) {
  return {
    async fetch(request, env) {
      const token = request.headers.get("Cf-Access-Jwt-Assertion");
      if (
        !(await verifyAccessJwt(token, {
          team: env.ACCESS_TEAM_DOMAIN,
          aud: env.ACCESS_AUD,
        }))
      ) {
        return new Response("Forbidden", {
          status: 403,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      }
      // The token has done its job; keep it out of the asset layer.
      const forwarded = new Request(request);
      forwarded.headers.delete("Cf-Access-Jwt-Assertion");
      const res = await env.ASSETS.fetch(forwarded);
      if (res.status !== 404) return res;
      // A preview of a closed (or never opened) PR goes back to the page it previews; a <page>/pull/<n>/ one goes to
      // the list of open previews, <page>/pulls/, when the site has it.
      // Only when that preview has no page at all, so a missing file inside a live preview is still a 404.
      const m = new URL(request.url).pathname.match(previewRoot);
      // m[1] must stay a path on this origin: "//host/pr-1/" would be a protocol-relative redirect to another site.
      if (!m || m[1].startsWith("//") || m[1].includes("\\")) return res;
      const root = new URL(request.url);
      root.pathname = m[0].endsWith("/") ? m[0] : `${m[0]}/`;
      root.search = "";
      const missing = async (pathname) => {
        const url = new URL(root);
        url.pathname = pathname;
        return (
          (await env.ASSETS.fetch(new Request(url, forwarded))).status === 404
        );
      };
      if (!(await missing(root.pathname))) return res;
      const list = `${m[1]}/pulls/`;
      const location =
        /\/pull\/\d+\/?$/.test(m[0]) && !(await missing(list))
          ? list
          : `${m[1]}/`;
      return new Response(null, {
        status: 302,
        headers: { Location: location, "Cache-Control": "no-store" },
      });
    },
  };
}
