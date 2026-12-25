# Design: how a site gets the Worker

## Why one package

Each Access-gated site needs the same Worker, and wrangler bundles it from the site's own checkout. Vendoring a copy into every site drifts: a fix lands at the source and sites keep deploying the old code until someone re-syncs them.

The code holds nothing site-specific (hostnames, team domain and audience tags live in each site's `wrangler.jsonc` and variables), so it is published here once, as `@aardeyamz/infra-cf-worker`.

## Options

| Option                                                           | Verdict                                                                                                                                     |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| npmjs.org package                                                | Needs an npm org, trusted publishing, and a `package.json`, lockfile and `npm ci` in every site, in the job that holds the Cloudflare token |
| npm git dependency                                               | Same `package.json` cost; used only for local `wrangler dev`                                                                                |
| GitHub Packages                                                  | Installs need a token even for public packages                                                                                              |
| **This repo's `action.yml`, called by the shared deploy action** | **Chosen.** No registry, token or `package.json` in the sites                                                                               |

## Chain of pins

```mermaid
flowchart LR
    fix["PR here"] --> tag["tag vX.Y.Z"]
    tag -->|Dependabot PR| wf["infra-workflows<br/>deploy-cloudflare"]
    wf -->|release| bump["bump PR in each site"]
    bump --> deploy["site deploys"]
```

The tests run here, against the exact commit the sites deploy. A site PR can change only its one-line `worker/worker.mjs`, and the deploy job runs no code from a pull request.

## Risks

| Risk                                                        | Mitigation                                                                                                          |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| A bad release breaks every site at once                     | It passes this repo's CI, the infra-workflows release, then each site's bump PR (whose preview deploy exercises it) |
| A change takes two hops to reach a site                     | Dependabot opens the infra-workflows PR; both hops are routine                                                      |
| Public code shows how sites are gated                       | A standard Access JWT check with no config; the gate is Access and the audience tags, not secrecy                   |
| A site's own copy in `node_modules` shadows the shipped one | The action refuses to overwrite a different copy                                                                    |
