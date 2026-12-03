# infra-cf-worker

[![CI](https://github.com/AardeYamz/infra-cf-worker/actions/workflows/ci.yml/badge.svg)](https://github.com/AardeYamz/infra-cf-worker/actions/workflows/ci.yml)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare_Workers-F38020?logo=cloudflareworkers&logoColor=white)](https://workers.cloudflare.com/)
[![Node.js](https://img.shields.io/badge/Node.js-5FA04E?logo=nodedotjs&logoColor=white)](https://nodejs.org/)

The Cloudflare Worker shared by the Access-gated project sites (`yl-trips`, `yl-timeline`, `yl-37-bestick-rd`): it serves a site's static assets only to requests that carry a valid Cloudflare Access JWT. Packaged as `@aardeyamz/infra-cf-worker`, with an action that installs it into a site's checkout before `wrangler deploy`.

## Architecture

```mermaid
flowchart LR
    subgraph repo["infra-cf-worker"]
        pkg["index.mjs, access.mjs<br/>@aardeyamz/infra-cf-worker"]
        act["action.yml<br/>installs into node_modules"]
    end
    pkg --> act
    wf["infra-workflows<br/>deploy-cloudflare"] -->|"uses: @sha"| act
    act --> site["site checkout<br/>worker/worker.mjs imports it"]
    site -->|"wrangler deploy"| cf["Cloudflare Worker<br/>behind Access"]
    dns["infra-dns"] -. "Access apps, ACCESS_AUD" .-> cf
```

- **What it checks:** `verifyAccessJwt(token, { team, aud })` checks the `Cf-Access-Jwt-Assertion` token: RS256 signature against the team's published signing keys, `exp`, `nbf`, issuer and audience. `aud` may be a comma-separated list (one tag per Access application). Keys are cached for an hour; an unknown `kid` (Cloudflare rotated its keys) forces a refetch, at most once a minute.
- **The Worker:** `createWorker()` returns 403 without a valid token and fails closed: if `ACCESS_AUD` or `ACCESS_TEAM_DOMAIN` is missing, every request is refused. It strips the token before passing the request to the `ASSETS` binding. A 404 under `<page>/pr-<n>/` whose preview has no page at all (a closed PR) redirects to `<page>/`; a missing file inside a live preview stays 404. Paths that would make a protocol-relative redirect are not redirected.
- **Preview paths:** `previewRoot` defaults to a one-segment page (`/timeline/pr-3/`). A site whose pages sit deeper passes its own pattern.
- **Config:** nothing site-specific lives here. Each site sets `ACCESS_TEAM_DOMAIN` under `vars` in its `wrangler.jsonc` and passes `ACCESS_AUD` (its repo variable, published by infra-dns) at deploy.

## Code structure

```
index.mjs         createWorker({ previewRoot }): the Worker; re-exports verifyAccessJwt
access.mjs        verifyAccessJwt: the Access JWT check
test/             node:test suite for both
action.yml        composite action: copies the package to <path>/node_modules/@aardeyamz/infra-cf-worker
package.json      the package (no dependencies)
docs/             plans
.github/          CI (shared ci.yml plus an action self-test) and Dependabot
```

Change the Worker here only; sites never carry their own copy.

## Use it in a site

`worker/worker.mjs`:

```js
import { createWorker } from '@aardeyamz/infra-cf-worker';
export default createWorker();   // trips: createWorker({ previewRoot: /^(\/.+?)\/pr-\d+(?:\/|$)/ })
```

`wrangler.jsonc` keeps `"main": "worker/worker.mjs"`, sets `ACCESS_TEAM_DOMAIN` under `vars` and binds the assets as `ASSETS` with `run_worker_first: true`. Before `wrangler deploy`, install the package with the action, pinned by SHA:

```yaml
- uses: AardeYamz/infra-cf-worker@<sha> # vX.Y.Z
  with:
    path: .   # the folder with wrangler.jsonc
```

The shared `preview-deploy.yml` in infra-workflows is to do this for every `access-gated: true` deploy, so the sites need no step of their own ([docs/plan.md](docs/plan.md)). The action refuses to overwrite a different copy already in `node_modules`.

## Related repos

| Repo | Role |
|---|---|
| [infra-workflows](https://github.com/AardeYamz/infra-workflows) | Shared CI; its `deploy-cloudflare` action installs this package for access-gated deploys |
| [yl-trips](https://github.com/AardeYamz/yl-trips), [yl-timeline](https://github.com/AardeYamz/yl-timeline), [yl-37-bestick-rd](https://github.com/AardeYamz/yl-37-bestick-rd) | The sites that deploy this Worker |
| [infra-sites](https://github.com/AardeYamz/infra-sites) | Former home of the Worker (`worker/`, `scripts/sync.py`); keeps token minting and the runner kit |
| [infra-dns](https://github.com/AardeYamz/infra-dns) | Access applications in front of the Workers; publishes `ACCESS_AUD` to each site |

## Getting started

You need Node 24 or later. No install step: the package has no dependencies.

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

Bump `version` in `package.json` in the PR, then after merging tag the merge commit `vX.Y.Z` (matching) and push the tag. Consumers pin the tag's commit SHA.

## Docs

- [docs/plan.md](docs/plan.md): moving the sites from vendored copies to this package.
