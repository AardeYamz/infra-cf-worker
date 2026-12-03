# Plan: move the sites from vendored copies to infra-cf-worker

Status: in progress, started 2026-12-03.

## Why

The Access-gated Worker lived in the private `infra-sites` repo, and `infra-sites/scripts/sync.py` copied it into each
site's `vendor/sites-worker/` (yl-trips, yl-timeline, yl-37-bestick-rd). It was copied because wrangler bundles the
Worker from the site's checkout and cannot import from a private repo without a token.

Copying by hand drifts. infra-sites `0b408ad` (2026-11-12) stopped the closed-PR preview fallback forwarding the Access
JWT to the `ASSETS` binding, but no site was re-synced, so all three kept deploying the older code until the resync PRs
of 2026-12-03 (step 0).

The code holds nothing private (no hostnames, team domain or audience tags: those are in each site's `wrangler.jsonc`
and `ACCESS_AUD` variable), so it now lives in this public repo as `@aardeyamz/infra-cf-worker`.

## How a site gets the package

| Option | Verdict |
|---|---|
| npmjs.org package | Needs an npm org and trusted publishing, plus a `package.json`, lockfile and `npm ci` in yl-trips and yl-timeline (which have none), in the job that holds the Cloudflare token |
| npm git dependency (`github:AardeYamz/infra-cf-worker#vX`) | Works now that the package has its own repo, but has the same `package.json` cost; used only for local `wrangler dev` |
| GitHub Packages | Installs need a token even for public packages |
| **This repo's `action.yml`, called by infra-workflows `deploy-cloudflare`** | **Chosen.** No registry, token or `package.json` in the sites |

The chain of pins:

1. `deploy-cloudflare/action.yml` in infra-workflows runs `uses: AardeYamz/infra-cf-worker@<sha> # vX.Y.Z` when
   `access-gated` is `true`, before `wrangler deploy`. infra-workflows' Dependabot bumps that pin.
2. An infra-workflows release then reaches every site through `bump-consumers`, as for any shared-workflow change.
3. A site's `worker/worker.mjs` is one line: `import { createWorker } from '@aardeyamz/infra-cf-worker'`.

So a Worker fix is: PR here, tag, Dependabot PR in infra-workflows, merge (release), bump PRs in the sites auto-merge.
The tests run here, against the exact commit the sites end up deploying. A site PR can still change only its own
one-line `worker/worker.mjs`, and the deploy job still runs no code from a pull request.

## Steps

### 0. Resync the vendored copies (done 2026-12-03)

`sync.py` from infra-sites `18408f3` into all three sites: yl-trips #184, yl-timeline #141, yl-37-bestick-rd #209.

### 1. This repo (done 2026-12-03)

Package, tests, `action.yml`, CI (shared `ci.yml` plus an action self-test that bundles with `wrangler deploy
--dry-run`), Dependabot. Tag `v1.0.0` once CI is green.

Still to do here: apply the default-branch and `release-tags` rulesets (copy from infra-workflows `.github/rulesets/`),
add the repo to dev-repos `repos.json` and the GitHub App installation, run `apply-repo-settings.sh` for it, and
consider a release workflow that tags `v<package.json version>` on merge.

### 2. infra-workflows: install it in access-gated deploys (minor release)

- `deploy-cloudflare/action.yml`: a step `if: inputs.access-gated == 'true'` with
  `uses: AardeYamz/infra-cf-worker@<sha> # v1.0.0` before the deploy step (path `.`).
- `.github/dependabot.yml`: add `/deploy-cloudflare` to the github-actions `directories` so the pin is bumped.
- `preview-deploy.yml` header and README: say access-gated deploys get `@aardeyamz/infra-cf-worker`.
- Label `release:minor`. Harmless for sites still on the vendored copy: their `worker.mjs` imports a relative path,
  so the extra `node_modules` entry is unused.

### 3. Each site: switch the import (one PR each, after its bump to the step 2 release)

- `worker/worker.mjs`: `import { createWorker } from '@aardeyamz/infra-cf-worker'`; update its comment.
- Delete `vendor/sites-worker/`.
- Remove `node --test vendor/sites-worker/worker/*.test.mjs` from `pr-previews-deploy.yml` `stage-command` (all three),
  yl-trips `deploy.yml` ("Test the Access JWT check") and yl-37-bestick-rd `ci.yml` (unit run).
- `.gitignore`: `node_modules/`.
- README, CLAUDE.md, `docs/reference.md` (yl-timeline), `docs/SECURITY-REVIEW.md` (yl-trips): replace the vendored-copy
  wording; local `wrangler dev` uses `npm install --no-save github:AardeYamz/infra-cf-worker#vX.Y.Z`.
- Verify on the PR preview: `https://pr.yannisl.am/<site>/pr-<n>/` returns 403 without an Access session and loads
  with one; a closed-PR path redirects. Check the main deploy the same way after merging.

### 4. infra-sites: retire the old source

- Delete `worker/` and `scripts/sync.py`; drop the Worker tests from its CI.
- README: replace "The Worker" and "Use it in a project" with a pointer here; redraw the architecture diagram and run
  mermaid-lint and d2-lint.
- Update mentions in infra-sites `docs/secrets.md`, dev-repos `docs/gitops.md` and `docs/naming.md`.
- Finally, search the org for `vendor/sites-worker` to confirm nothing is left.

## Risks

| Risk | Mitigation |
|---|---|
| A bad Worker release breaks every site at once | It passes this repo's CI, then infra-workflows' release, then each site's bump PR (whose preview deploy exercises it) before reaching main |
| A Worker change now takes two hops (tag here, then an infra-workflows release) | Dependabot opens the infra-workflows PR; both hops are routine |
| Public code shows how the sites are gated | A standard Access JWT check with no config; the gate is Access and the audience tags, not the code's secrecy |
| A site's own `node_modules/@aardeyamz/infra-cf-worker` shadows the shipped one | The action refuses to overwrite a different copy |
