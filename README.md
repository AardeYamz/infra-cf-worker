# Cloudflare Access Asset Worker (infra-cf-worker)

[![CI](https://github.com/AardeYamz/infra-cf-worker/actions/workflows/ci.yml/badge.svg)](https://github.com/AardeYamz/infra-cf-worker/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/AardeYamz/infra-cf-worker/graph/badge.svg)](https://codecov.io/gh/AardeYamz/infra-cf-worker)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare_Workers-F38020?logo=cloudflareworkers&logoColor=white)](https://workers.cloudflare.com/)
[![Node.js](https://img.shields.io/badge/Node.js-5FA04E?logo=nodedotjs&logoColor=white)](https://nodejs.org/)

A Cloudflare Worker for static sites behind Cloudflare Access: it serves a site's assets only to requests that carry a valid Access JWT (a public site can opt out with `publicSite: true`). Packaged as `@aardeyamz/infra-cf-worker`, with an action that installs it into a site's checkout before `wrangler deploy`.

## Architecture

```mermaid
flowchart LR
    subgraph repo["infra-cf-worker"]
        pkg["index.mjs, access.mjs<br/>@aardeyamz/infra-cf-worker"]
        lock["package-lock.json<br/>pins jose"]
        act["action.yml<br/>copies the package, npm ci"]
    end
    jose["jose (npm)<br/>JWKS cache, jwtVerify"]
    pkg -->|imports| jose
    lock -.-> jose
    pkg --> act
    wf["infra-workflows<br/>deploy-cloudflare"] -->|"uses: @sha"| act
    act --> site["site checkout<br/>worker/worker.mjs imports it"]
    site -->|"wrangler deploy<br/>bundles jose"| cf["Cloudflare Worker<br/>behind Access"]
    access["Cloudflare Access app"] -. "ACCESS_AUD" .-> cf
    cf -->|"fetch signing keys"| certs["team certs endpoint<br/>/cdn-cgi/access/certs"]
```

The detailed view, from install to a request being served or refused: [`docs/worker.d2`](docs/worker.d2), rendered below.

![How the package reaches a site's Worker, and how the Worker checks each request](docs/worker.svg)

- **What it checks:** `verifyAccessJwt(token, { team, aud })` checks the `Cf-Access-Jwt-Assertion` token: RS256 signature against the team's published signing keys, `exp`, `nbf`, issuer and audience, using [jose](https://github.com/panva/jose). `aud` may be a comma-separated list. Keys are cached for an hour; an unknown `kid` (Cloudflare rotated its keys) forces a refetch, at most once a minute. After a failed fetch it waits 10 seconds before trying again (requests fail closed meanwhile), so a certs outage does not turn every visit into a fetch. jose shares an in-flight fetch between concurrent callers in Node; on Workers it deliberately does not (a Worker may not await I/O started by another request), so a cold burst there fetches once per concurrent request.
- **Audiences by path:** each `ACCESS_AUD` entry is `<aud>` (any path) or `<aud>@<host>/<path>`, one per destination of an Access app. The Worker accepts only the audiences of the most specific destination covering the request, as Access does at the edge, so a guest's token for `/app/limited` does not open `/app`, even if a route or app is misconfigured. With any `@` entry, a URL no entry covers is refused, as is a path with an encoded slash or an empty segment.
- **The Worker:** `createWorker()` returns 403 without a valid token and fails closed: if `ACCESS_AUD` or `ACCESS_TEAM_DOMAIN` is missing, every request is refused. It strips the token before passing the request to the `ASSETS` binding. A 404 under `<page>/pr-<n>/` or `<page>/pull/<n>/` whose preview has no page at all (a closed PR) redirects to `<page>/` (from `pull/<n>`, to the preview list `<page>/pulls/` when the site has it); a missing file inside a live preview stays 404. Paths that would make a protocol-relative redirect are not redirected.
- **Public sites:** `createWorker({ publicSite: true })` skips the Access check. It takes the boolean `true` only, and refuses every request if `ACCESS_AUD` is also set, so an access-gated deploy stays closed. Defaults are then `PUBLIC_HEADERS` (`Referrer-Policy: strict-origin-when-cross-origin`, `nosniff`, `X-Frame-Options: DENY`), with `noindex` only on previews and their list. Deploy it without `access-gated`, and install the package with the action.
- **Headers:** every asset response gets `X-Robots-Tag: noindex, nofollow`, `Referrer-Policy: no-referrer`, `Cache-Control: private, no-cache`, `X-Content-Type-Options: nosniff` and `X-Frame-Options: DENY`, replacing what the assets or `_headers` say. With `themeOrigin` (the host the list loads its theme from), `<page>/pulls/` (the shared preview list, one-segment `<page>`) also gets a Content-Security-Policy allowing that host and jsDelivr. A site's own pages keep their CSP in its `_headers`. Both can be changed: `createWorker({ themeOrigin: "https://theme.example.com", headers: { "X-Frame-Options": "SAMEORIGIN", "Cache-Control": null }, previewListCsp: "..." })`. `headers` adds or replaces (`null` leaves what the assets sent); `previewListCsp` replaces the whole list policy (`null` sets none).
- **Preview paths:** `previewRoot` defaults to a one-segment page (`/app/pr-3/`, `/app/pull/3/`). A site whose pages sit deeper passes its own pattern.
- **Config:** nothing site-specific lives here. Each site sets `ACCESS_TEAM_DOMAIN` under `vars` in its `wrangler.jsonc` and passes `ACCESS_AUD` (the audience tags of its Access applications, ideally with their destinations, e.g. from a repo variable) at deploy.

## Code structure

```
index.mjs         createWorker({ previewRoot, headers, themeOrigin, previewListCsp, publicSite }): the Worker; re-exports verifyAccessJwt and audiencesFor
access.mjs        verifyAccessJwt: the Access JWT check; audiencesFor: which audiences a URL accepts
test/             node:test suite for both
action.yml        composite action: copies the package to <path>/node_modules/@aardeyamz/infra-cf-worker and runs npm ci there
package.json      the package (one dependency: jose); package-lock.json pins it
docs/worker.d2    the detailed diagram (rendered to docs/worker.svg)
.github/          CI (shared ci.yml plus an action self-test), Dependabot, and the rulesets (rulesets/, applied with gh api)
```

Change the Worker here only; sites never carry their own copy. Why it is shipped this way: [docs/design.md](docs/design.md).

## Use it in a site

`worker/worker.mjs`:

```js
import { createWorker } from "@aardeyamz/infra-cf-worker";
export default createWorker(); // pages deeper than one segment: createWorker({ previewRoot: /^(\/.+?)\/(?:pr-|pull\/)\d+(?:\/|$)/ })
```

`wrangler.jsonc` keeps `"main": "worker/worker.mjs"`, sets `ACCESS_TEAM_DOMAIN` under `vars` and binds the assets as `ASSETS` with `run_worker_first: true`. Before `wrangler deploy`, install the package with the action, pinned by SHA:

```yaml
- uses: AardeYamz/infra-cf-worker@<sha> # vX.Y.Z
  with:
    path: . # the folder with wrangler.jsonc
```

The shared `preview-deploy.yml` in [infra-workflows](https://github.com/AardeYamz/infra-workflows) does this for every `access-gated: true` deploy, so a site that deploys with it needs no step of its own. The action refuses to overwrite a different copy already in `node_modules`.

## Related repos

| Repo                                                            | Role                                                                                     |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| [infra-workflows](https://github.com/AardeYamz/infra-workflows) | Shared CI; its `deploy-cloudflare` action installs this package for access-gated deploys |

## Getting started

You need Node 24 or later. Install the dependency with `npm ci`.

To run a site locally with `wrangler dev`, install the package into it first:

```
npm install --no-save github:AardeYamz/infra-cf-worker#vX.Y.Z
```

## Testing

```
npm test          # the Worker and JWT tests (node:test)
```

The tests sign tokens with a generated key pair and stub the `ASSETS` binding and the signing-key fetch, so they need no network. CI also runs `action.yml` into a throwaway site and bundles it with `wrangler deploy --dry-run`.

## Releases

Raise `version` in `package.json` in any PR that changes the package (`index.mjs`, `access.mjs`, `action.yml`, `package.json`): patch for a fix, minor for a feature, major for a breaking change. CI's `version` job fails otherwise. After the merge, [`release.yml`](.github/workflows/release.yml) tags the merge commit `v<version>` and creates a release; consumers pin that commit's SHA (infra-workflows' Dependabot opens the bump).

`main` takes changes only through PRs that pass `ci / gate`, `action` and `version` ([default-branch ruleset](.github/rulesets/default-branch-protection.json)), and a `vX.Y.Z` tag cannot be moved or deleted ([release-tags](.github/rulesets/release-tags.json)). After editing one: `gh api repos/AardeYamz/infra-cf-worker/rulesets/<id> --method PUT --input .github/rulesets/<file>.json`.
