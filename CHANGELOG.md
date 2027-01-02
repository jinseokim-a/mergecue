# Changelog

## 0.4.0 · 2027-01-02

- New repairs require a trusted local adapter. Choose an absolute path with `--ai-command` or `MERGECUE_AI_COMMAND`. Existing verified patches can still be applied without generating a new edit.
- Pass requests over standard input with an isolated working directory and temporary home. Fail before recording a new attempt if the adapter is missing.

## 0.3.0 · 2026-12-31

- Add foreground HTTP monitoring, consecutive-failure and recovery thresholds, live loopback dashboards and offline incident reports.
- Record successful manual deployments or import GitHub deployment statuses. Match the service, environment, observed version and first failure time. Mark insufficient evidence explicitly.
- Add optional repair generation and support for local adapters. Verify a one-file import change statically, or run a selected regression in offline Docker against a deployed snapshot. Save a patch and optionally create a local branch.
- Keep pending, verified, locally applied and recovered states separate. Reconcile interrupted branch creation without reissuing a model request.
- Add a replayable incident example, browser tests and Docker verification on Linux CI.

## 0.2.0 · 2026-12-30

- Discover up to 20 open non-draft pull requests with `github OWNER/REPO --open`. Recheck target branches and handle historical PR base SHAs using a verified live branch tip.
- Request measured alternatives with `--plan`, preview each in the standalone report, and consume the first candidate set from GitHub Action outputs. The full-queue check still controls the exit status.
- Resolve committed JS and TypeScript path aliases, JSONC and relative config inheritance. Mark compiler-dependent type uses as coverage gaps. Preserve runtime checks for value uses and verbatim module syntax.
- Avoid repacking synthetic merge objects. Reuse bounded Git blob reads across snapshots.
- Exercise the interactive report in Chrome during CI. Browser tooling is a development dependency only.

## 0.1.0 · 2026-12-30

The first release rehearses up to 20 GitHub pull requests or local Git revisions in a fixed order.

- Detect newly missing relative modules, missing symbols and ambiguous star exports in JavaScript and TypeScript.
- Separate Git conflicts, pre-existing findings, skipped requests and new failures.
- Replay measured subsets and see the effect of an explicit export in the [interactive demo](https://jinseokim-a.github.io/mergecue/).
- Use text, Markdown, JSON or an offline HTML report from the CLI. Run the read-only GitHub Action with a list of PR numbers or local refs.
- Install from a Git tag or download a self-contained npm archive.

See [scope and limits](docs/design.md) for resolution behavior and guarantees.
