// A Worker that serves static assets only to requests carrying a valid Cloudflare Access JWT.
// Access already gates the route; this is the second lock, so a misconfigured route or a turned-on workers.dev URL
// cannot expose the site. Fails closed: if ACCESS_AUD or ACCESS_TEAM_DOMAIN is missing, every request is refused.
// A public site has to say so: createWorker({ publicSite: true }).
//
//   import { createWorker } from '@aardeyamz/infra-cf-worker';
//   export default createWorker();
import { audiencesFor, verifyAccessJwt } from "./access.mjs";

export { audiencesFor, verifyAccessJwt };

// The defaults set on every asset response, in place of what the assets (or a site's _headers) say: the pages are private, so never
// indexed, cached by the browser only and revalidated, never framed or sniffed, and no Referer sent out.
// A site's own Content-Security-Policy stays in its _headers, since each one loads from different hosts.
export const SECURITY_HEADERS = {
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "private, no-cache",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

// The defaults of a public site (publicSite: true): indexed and cached as the assets say, except its previews.
export const PUBLIC_HEADERS = {
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

// <page>/pulls/, the list of open previews (the shared preview-index). Its policy allows AG Grid from jsDelivr and the
// site's theme host, which the site names (themeOrigin): no host of anyone's is built in.
const PREVIEW_LIST = /^\/[^/]+\/pulls(?:\/|$)/;
export function buildPreviewListCsp(themeOrigin) {
  const theme = themeOrigin ? ` ${themeOrigin}` : "";
  return `default-src 'none'; script-src 'self' https://cdn.jsdelivr.net${theme}; style-src 'self' 'unsafe-inline'${theme}; img-src 'self' data:${theme}; font-src 'self' data:${theme}; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'`;
}

// A value of null leaves that header as the assets sent it.
function withHeaders(res, pathname, headers, previewListCsp) {
  const out = new Response(res.body, res);
  for (const [name, value] of Object.entries(headers))
    if (value !== null) out.headers.set(name, value);
  if (previewListCsp !== null && PREVIEW_LIST.test(pathname))
    out.headers.set("Content-Security-Policy", previewListCsp);
  return out;
}

// Matches <page>/pr-<n>/... and <page>/pull/<n>/... where <page> is one path segment (/app/pr-3/, /app/pull/3/). A project whose page lives deeper
// (/docs/2026/guide/pr-3/) passes its own: createWorker({ previewRoot: /^(\/.+?)\/pr-\d+(?:\/|$)/ }) (capture 1 is <page>, the match is the preview).
export const SINGLE_SEGMENT_PREVIEW = /^(\/[^/]+)\/(?:pr-|pull\/)\d+(?:\/|$)/;

// publicSite: serve everyone, with no Access check. Only the boolean true does it, and a Worker that also has ACCESS_AUD
// refuses every request, so a private site's deploy cannot be opened by this option.
// headers: added to the defaults (SECURITY_HEADERS, or PUBLIC_HEADERS) or replacing them, by the same spelling; null drops a default.
// themeOrigin: the host the preview list loads its theme from, such as "https://theme.example.com". Naming it sets the
// list's policy; without it (and without previewListCsp) the Worker sets none and _headers applies.
// previewListCsp: the list's whole policy, for a list that loads from other hosts; null sets none.
export function createWorker({
  previewRoot = SINGLE_SEGMENT_PREVIEW,
  headers,
  themeOrigin,
  previewListCsp = themeOrigin ? buildPreviewListCsp(themeOrigin) : null,
  publicSite = false,
} = {}) {
  const isPublic = publicSite === true;
  const merged = {
    ...(isPublic ? PUBLIC_HEADERS : SECURITY_HEADERS),
    ...headers,
  };
  const finish = (res, pathname) => {
    const out = withHeaders(res, pathname, merged, previewListCsp);
    // A public site's previews and their list stay out of search engines.
    if (isPublic && (previewRoot.test(pathname) || PREVIEW_LIST.test(pathname)))
      out.headers.set("X-Robots-Tag", "noindex, nofollow");
    return out;
  };
  const allowed = async (request, env) =>
    isPublic
      ? !env.ACCESS_AUD
      : verifyAccessJwt(request.headers.get("Cf-Access-Jwt-Assertion"), {
          team: env.ACCESS_TEAM_DOMAIN,
          aud: audiencesFor(env.ACCESS_AUD, request.url),
        });
  return {
    async fetch(request, env) {
      if (!(await allowed(request, env))) {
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
      const { pathname } = new URL(request.url);
      if (res.status !== 404) return finish(res, pathname);
      // A preview of a closed (or never opened) PR goes back to the page it previews; a <page>/pull/<n>/ one goes to
      // the list of open previews, <page>/pulls/, when the site has it.
      // Only when that preview has no page at all, so a missing file inside a live preview is still a 404.
      const m = pathname.match(previewRoot);
      // m[1] must stay a path on this origin: "//host/pr-1/" would be a protocol-relative redirect to another site.
      if (!m || m[1].startsWith("//") || m[1].includes("\\"))
        return finish(res, pathname);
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
      if (!(await missing(root.pathname))) return finish(res, pathname);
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
