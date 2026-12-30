# MergeCue

**Find pull requests that merge cleanly but break imports together.**

[![CI](https://github.com/jinseokim-a/mergecue/actions/workflows/ci.yml/badge.svg)](https://github.com/jinseokim-a/mergecue/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-176045)](LICENSE)
[Interactive demo](https://jinseokim-a.github.io/mergecue/) · [Download](https://github.com/jinseokim-a/mergecue/releases/latest) · [한국어](docs/README.ko.md)

MergeCue takes a list of GitHub PRs or local Git refs, simulates merging them in order and traces new JavaScript and TypeScript import errors to a specific combination. It works from Git objects without checking out candidate branches, installing their dependencies or executing their code.

[![Interactive report showing seven clear combinations and one broken combination. Two providers export format through index.mjs and the invoice import becomes ambiguous.](docs/demo.png)](https://jinseokim-a.github.io/mergecue/)

## See the failure

Open the [browser demo](https://jinseokim-a.github.io/mergecue/). Switch off any PR, then select all three and click **Try the fix**. Every selection replays a result computed from a real Git history.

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
npx --yes github:jinseokim-a/mergecue#v0.1.0 demo --html demo.html
```

For repeated use, install the [release tarball](https://github.com/jinseokim-a/mergecue/releases/latest). It bundles the parser and its dependencies. The following command works offline after downloading the file.

```sh
npm install --global --offline --ignore-scripts ./mergecue-0.1.0.tgz
mergecue demo
mergecue demo --fixed
```

### Check an open PR queue

Replace the repository and PR numbers with your own. All PRs must be open against the same base branch. Their order matters.

```sh
mergecue github OWNER/REPO 12 34 56 --html queue.html
```

This mode reads PR metadata from GitHub.com, fetches the selected refs into a temporary bare repository and verifies that the fetched commits match the API response. It fetches full history, which can be large. For private repositories or rate limits, provide `MERGECUE_GITHUB_TOKEN` with read access to contents and pull requests. GitHub credentials are otherwise unused.

### Check local branches

```sh
mergecue check --base main feature/dates feature/billing --html queue.html
mergecue check --base origin/main topic-a topic-b --format json > result.json
mergecue check --repo ../project --base main topic-a --format markdown
```

Only committed revisions participate. Dirty files and staged changes stay out of the rehearsal. Open the HTML file in a browser to inspect saved combinations offline. Use `--force` to replace an existing report.

### Run as a GitHub Action

Save this example as `.github/workflows/rehearse.yml` in the repository you want to check. Start it from **Actions → Rehearse PRs → Run workflow** with space-separated PR numbers.

```yaml
name: Rehearse PRs
on:
  workflow_dispatch:
    inputs:
      prs:
        description: Open PR numbers in merge order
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
      - uses: jinseokim-a/mergecue@v0.1.0
        id: cue
        with:
          pull-requests: ${{ inputs.prs }}
          token: ${{ github.token }}
```

The action writes a job summary and exposes `status`, `skipped`, `report` (JSON path) and `html` (HTML path). It posts no comments. For a local checkout with full history, supply `base` and space-separated `refs` instead of `pull-requests`. See [CI](.github/workflows/ci.yml) for a working example. For production, pin actions to a reviewed commit SHA.

## What the result means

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

MergeCue follows static relative imports and re-exports in `.js`, `.mjs`, `.jsx`, `.ts`, `.mts` and `.tsx`. It understands aliases, default and namespace bindings, star exports, cycles, explicit type-only imports and common TS extension substitutions. It uses a conservative resolver. It does not read your bundler configuration or run a TypeScript type check.

External packages, dynamic imports, CommonJS, path aliases, ambiguous paths and unsupported syntax can limit coverage. Keep your build, tests and merge-queue checks. Reports can contain private filenames, ref names and module specifiers. Review them before sharing.

[How it works and limits](docs/design.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT license](LICENSE)
