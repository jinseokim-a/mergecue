# MergeCue

[한국어](docs/README.ko.md) · **English** · [日本語](docs/README.ja.md)

**Catch import errors that only appear when PRs merge together. Match service failures to deployed versions.**

[![CI](https://github.com/jinseokim-a/mergecue/actions/workflows/ci.yml/badge.svg)](https://github.com/jinseokim-a/mergecue/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-176045)](LICENSE)

[Try the PR demo](https://jinseokim-a.github.io/mergecue/) · [Replay an incident](https://jinseokim-a.github.io/mergecue/incidents.html) · [Download](https://github.com/jinseokim-a/mergecue/releases/latest)

> **You can use MergeCue without AI.** You can check PRs, plan merges, track deployments, monitor services and read reports without an AI tool, subscription or model API key. You only need an AI provider to generate a new code fix with `repair` or `watch --auto-repair`.

- **Before merging**, MergeCue checks GitHub pull requests or local commits together, shows where JavaScript and TypeScript imports break and suggests which PRs to defer. It reads Git objects without checking out branches or running project code.
- **After deployment**, it monitors an HTTP endpoint, compares failures with successful releases and shows the results in a local dashboard or an offline report.

[![Interactive report with three alternatives for keeping two PRs. Two providers export format through index.mjs and the invoice import becomes ambiguous.](docs/demo.png)](https://jinseokim-a.github.io/mergecue/)

## Quick start

The two browser demos above need no installation or account. To run the CLI, use **Node.js 22.13+** and **Git 2.43+** on Linux or macOS.

Run either example, then open the generated HTML file in your browser. The incident replay uses simulated HTTP checks and a recorded edit. Neither demo calls an AI provider.

```sh
npx --yes github:jinseokim-a/mergecue#v0.4.0 demo --html demo.html
npx --yes github:jinseokim-a/mergecue#v0.4.0 demo --incident --html incident.html
```

For repeated use, download [mergecue-0.4.0.tgz](https://github.com/jinseokim-a/mergecue/releases/download/v0.4.0/mergecue-0.4.0.tgz) and run these commands in the download directory. The archive bundles the parser and its dependencies for offline installation.

```sh
npm install --global --offline --ignore-scripts ./mergecue-0.4.0.tgz
mergecue --version
mergecue demo
mergecue demo --fixed
```

## After deployment

In the [incident replay](https://jinseokim-a.github.io/mergecue/incidents.html), select **Inspect the fix** to see the edit after three HTTP 503 responses. **Check recovery** shows the two healthy responses that close the incident. Verifying a patch alone leaves it open.

### Monitor a service

Run `deploy` after a successful deployment to record its version and commit. Your existing deployment process still publishes the code. Replace `HEAD` with the deployed commit and use your own health URL.

```sh
mergecue deploy --service invoices --env production --repo . --ref HEAD --version v1.4.1
mergecue watch --service invoices --env production --url http://127.0.0.1:8080/health --port 0
```

Open the local dashboard URL printed by `watch`. By default, the watcher waits five seconds between checks and allows three seconds for a response. Only HTTP 2xx counts as healthy. Three consecutive failures open an incident and two consecutive successes close it. Response bodies are never saved. Stop the foreground process with Ctrl+C or set a limit such as `--checks 12`.

In a second terminal, save an offline report for the same service and environment.

```sh
mergecue report --service invoices --env production --html service-report.html
```

You can also import successful deployments from GitHub. This example reads MergeCue’s own Pages history. Use the environment name registered in your repository.

```sh
mergecue deploy --service mergecue --env github-pages --github jinseokim-a/mergecue --limit 10
```

### Generate a code fix with AI (optional)

To generate a new edit, choose a [compatible local adapter](docs/incidents.md#adapter-protocol). Pass its absolute executable path with `--ai-command` or set `MERGECUE_AI_COMMAND`. The flag takes precedence. MergeCue verifies the proposed change locally. Replaying a saved, verified patch needs no provider.

Return `X-MergeCue-Version` even on failed health checks. Use the recorded version or the full commit SHA. GitHub imports use the full SHA. A match is a clue to the cause. Timing alone cannot authorize a repair.

**Only request a fix if you can share the selected source file and optional test with your AI provider.** The incident must still be active, the version must match exactly and the deployed commit must be available locally. Replace the example incident ID and file path with your own.

```sh
mergecue repair --service invoices --env production \
  --incident incident-1798621510000 --repo . --file src/invoice.mjs --branch \
  --ai-command /absolute/path/to/adapter
```

- The default check reproduces a static import error and runs the analysis again after the edit. For a logic bug, add `--test test/pricing.test.mjs`. The committed regression must fail before and pass after the edit in a local Docker container. Preload `node:24-bookworm-slim` first.
- MergeCue saves the verified patch locally. `--branch` also creates a local branch from the deployed commit without changing your checkout or staging area. MergeCue never pushes, merges or deploys the fix.
- To try a repair automatically, add `--auto-repair --repo . --file src/invoice.mjs --ai-command /absolute/path/to/adapter` to `watch`. Review the data you will share and any provider costs first.
- The default state directory is `~/.local/state/mergecue`. Set `XDG_STATE_HOME` or use `--state DIR` consistently across commands.

[Incident guide](docs/incidents.md) · [Privacy and security](SECURITY.md)

## Before merging

Open the [browser demo](https://jinseokim-a.github.io/mergecue/). Choose **Defer #43**, then **Show full queue** and **Try the fix**. Every selection replays a result computed from a real Git history.

| Sample PR | File | Change |
| --- | --- | --- |
| #41 | `index.mjs` | Re-exports date helpers alongside money helpers |
| #42 | `date.mjs` | Adds a second function named `format` |
| #43 | `invoice.mjs` | Imports `format` from the index |

Each PR passes alone. Every pair passes. Together the two star exports make `format` ambiguous. One explicit export in `index.mjs` resolves it.

```js
export { format } from './money.mjs';
```

The [integration tests](test/integration.test.mjs) compare all eight combinations before and after this edit against Node.js. A separate test adds 17 unrelated branches and checks that MergeCue isolates the same three.

### Rehearse open GitHub PRs

Replace `OWNER/REPO` with a GitHub.com repository. The first command selects up to four of the oldest open, non-draft PRs on its default branch. You can also specify a target branch, a count from 1 to 20, or an exact list in merge order.

```sh
mergecue github OWNER/REPO --open --plan --html queue.html
mergecue github OWNER/REPO --open --base release/2 --limit 6 --plan
mergecue github OWNER/REPO 12 34 56 --plan --format json > result.json
```

Automatic selection inspects at most 100 PR records. The report says when more PRs may exist. A queue with no eligible PRs returns exit 2. Explicit numbers can include drafts. All selected PRs must target the same branch.

MergeCue reads GitHub metadata, then fetches the selected refs with their histories into a temporary bare repository. This can be a large download. It checks the fetched commit IDs, using the live branch ref if a PR records an older base. For private repositories or rate limits, provide `MERGECUE_GITHUB_TOKEN` with contents and pull requests read permissions.

### Check local branches

```sh
mergecue check --base main feature/dates feature/billing --plan --html local.html
mergecue check --base origin/main topic-a topic-b --strict --format json > local.json
mergecue check --repo ../project --base main topic-a --format markdown
```

Only committed revisions participate. Dirty files and staged changes stay out of the rehearsal. Open the HTML file to replay saved combinations offline. Use `--force` to replace an existing report.

### Choose what to defer

Add `--plan` to request up to three of the largest combinations that passed the checks. In the demo, one option keeps #41 and #42 and defers #43. Select it to replay the actual two-PR result. Nothing is merged, edited or posted.

The planner only offers nonempty, checked subsets with supported source files. A partially checked subset can qualify by default. Use `--strict` to exclude every subset with skips. An incomplete search can miss larger alternatives. The **full queue still determines the exit code**, even when a smaller combination passes.

### Run as a GitHub Action

Save this example as `.github/workflows/rehearse.yml` in the repository you want to check. Start it from **Actions → Rehearse PRs → Run workflow** with `open` or space-separated PR numbers.

```yaml
name: Rehearse PRs
on:
  workflow_dispatch:
    inputs:
      prs:
        description: Enter open or a list of PR numbers in merge order
        default: open
        required: true
        type: string
permissions:
  contents: read
  pull-requests: read
jobs:
  rehearsal:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 24
          package-manager-cache: false
      - uses: jinseokim-a/mergecue@v0.4.0
        id: cue
        with:
          pull-requests: ${{ inputs.prs }}
          token: ${{ github.token }}
          plan: 'true'
```

The action writes a job summary. It posts no comments. With `pull-requests: open`, you can specify `base` and `limit`. For a checkout with full history, use `base` and space-separated `refs`. For production, pin actions to a reviewed commit SHA. See [CI](.github/workflows/ci.yml) for the tested local workflow.

| Output | Meaning |
| --- | --- |
| `status`, `skipped` | Full-queue result and number of coverage gaps |
| `keep`, `defer` | JSON arrays for the first plan, or empty arrays if none is available |
| `optimal` | Whether a larger qualifying group was ruled out, empty without planning |
| `truncated` | Whether automatic discovery may have omitted more PRs |
| `report`, `html` | Paths on the runner to the JSON and offline HTML reports |

Read step outputs in a later step with `if: always()` if a queue failure should still produce a report. A setup failure can occur before any outputs are written.

## What PR check results mean

- **Clear** means no new errors were detected among checked imports relative to the base. Inspect the skipped count before relying on a clear result.
- **Broken** reports a missing module, missing export or ambiguous export. In a verified reproducing set, removing any single PR makes that finding disappear in the checks performed. Other reproducing sets can exist.
- **Conflict** means Git could not merge the chosen sequence. The report lists conflicting files. No combined import check is claimed.

With 1–4 candidates MergeCue checks every subset in the supplied order. With 5–20 it checks the base, every single candidate and the full queue, then narrows full-queue findings within a 120-check budget. A conflict or the check limit can leave some combinations untested and the cause unresolved. The CLI gates the **full queue**.

| Exit | Meaning |
| --- | --- |
| `0` | No new import error or Git conflict, or the demo reproduced its expected result |
| `1` | New import errors or a Git conflict |
| `2` | Invalid input, operational failure or incomplete coverage with `--strict` |

## Scope

MergeCue follows static imports and re-exports in `.js`, `.mjs`, `.jsx`, `.ts`, `.mts` and `.tsx`. It resolves relative modules and a subset of committed `tsconfig.json` and `jsconfig.json` path aliases. Exact keys, single-wildcard patterns, ordered fallbacks, local config inheritance and common emitted extensions are supported.

Unresolved aliases, external packages, dynamic requests, CommonJS, compiler-dependent type imports and unsupported syntax can limit coverage. Use explicit `import type` where appropriate. MergeCue does not execute a bundler or type-check your project. Keep your builds and tests. Reports may include private filenames, ref names, symbols and specifiers. Review them before sharing.

[How it works and limits](docs/design.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT license](LICENSE)
