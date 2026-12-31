# MergeCue

**Rehearse pull requests before merging and investigate failures after deployment.**

[![CI](https://github.com/jinseokim-a/mergecue/actions/workflows/ci.yml/badge.svg)](https://github.com/jinseokim-a/mergecue/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-176045)](LICENSE)
[PR rehearsal](https://jinseokim-a.github.io/mergecue/) · [Incident replay](https://jinseokim-a.github.io/mergecue/incidents.html) · [Download](https://github.com/jinseokim-a/mergecue/releases/latest) · [한국어](docs/README.ko.md)

MergeCue simulates GitHub PRs or local Git revisions in order, traces new JavaScript and TypeScript import errors to specific changes, and can show which PRs to defer. PR checks work from Git objects without checking out candidate branches or running project code. The optional incident tools monitor an HTTP endpoint, correlate failures with releases and verify one-file repair proposals.

[![Interactive report with three alternatives for keeping two PRs. Two providers export format through index.mjs and the invoice import becomes ambiguous.](docs/demo.png)](https://jinseokim-a.github.io/mergecue/)

## After deployment

[Replay an incident](https://jinseokim-a.github.io/mergecue/incidents.html) from an HTTP 503 through a verified patch to two successful recovery checks. The replay runs offline and uses a recorded edit. For a monitored service, start with these commands after installing the CLI.

```sh
mergecue deploy --service invoices --env production --repo . --ref HEAD --version v1.4.1
mergecue watch --service invoices --env production --url http://127.0.0.1:8080/health --port 0
```

The watcher runs in the foreground. Open the loopback URL it prints, or inspect a snapshot from another terminal.

```sh
mergecue report --service invoices --env production --html incident.html
```

Return `X-MergeCue-Version` on failing responses to match a release or commit. Timing-only matches never authorize automatic repairs. AI requests require explicit opt-in and send selected code to a provider. The optional `--test` mode runs a selected regression in a constrained Docker container. No command pushes or deploys a fix. See the [incident guide](docs/incidents.md) for deployment imports, repair privacy, test requirements and recovery.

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

## Run it

Requires **Node.js 22.13+** and **Git 2.43+** on Linux or macOS. The public demo and local checks need no account or API key.

```sh
npx --yes github:jinseokim-a/mergecue#v0.3.0 demo --html demo.html
npx --yes github:jinseokim-a/mergecue#v0.3.0 demo --incident --html incident.html
```

For repeated use, install the [release tarball](https://github.com/jinseokim-a/mergecue/releases/latest). It bundles the parser and its dependencies. The following command works offline after downloading the file.

```sh
npm install --global --offline --ignore-scripts ./mergecue-0.3.0.tgz
mergecue demo
mergecue demo --fixed
```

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
      - uses: jinseokim-a/mergecue@v0.3.0
        id: cue
        with:
          pull-requests: ${{ inputs.prs }}
          token: ${{ github.token }}
          plan: 'true'
```

The action writes a job summary. It posts no comments. Use `base` and `limit` with `pull-requests: open`, or `base` and space-separated `refs` for an existing checkout with full history. For production, pin actions to a reviewed commit SHA. See [CI](.github/workflows/ci.yml) for the tested local workflow.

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
- **Broken** reports a missing module, missing export or ambiguous export. A verified reproducer is *1-minimal*. Removing any one of its members removed that finding in the checks performed. Other reproducing sets can exist.
- **Conflict** means Git could not merge the chosen sequence. The report lists conflicting files. No combined import check is claimed.

With 1–4 candidates MergeCue checks every subset in the supplied order. With 5–20 it checks the base, every single candidate and the full queue, then narrows full-queue findings within a 120-check budget. Unchecked combinations stay untested. A conflict or exhausted budget can leave isolation incomplete. The CLI gates the **full queue**.

| Exit | Meaning |
| --- | --- |
| `0` | No new import error or Git conflict, or the demo reproduced its expected result |
| `1` | New import errors or a Git conflict |
| `2` | Invalid input, operational failure or incomplete coverage with `--strict` |

## Scope

MergeCue follows static imports and re-exports in `.js`, `.mjs`, `.jsx`, `.ts`, `.mts` and `.tsx`. It resolves relative modules and a subset of committed `tsconfig.json` and `jsconfig.json` path aliases. Exact keys, single-wildcard patterns, ordered fallbacks, local config inheritance and common emitted extensions are supported.

Unresolved aliases, external packages, dynamic requests, CommonJS, compiler-dependent type imports and unsupported syntax can limit coverage. Use explicit `import type` where appropriate. MergeCue does not execute a bundler or type-check your project. Keep your builds and tests. Reports may include private filenames, ref names, symbols and specifiers. Review them before sharing.

[How it works and limits](docs/design.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT license](LICENSE)
