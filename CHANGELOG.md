# Changelog

## 0.1.0 · 2026-12-30

The first release rehearses up to 20 GitHub pull requests or local Git revisions in a fixed order.

- Detect newly missing relative modules, missing symbols and ambiguous star exports in JavaScript and TypeScript.
- Separate Git conflicts, pre-existing findings, skipped requests and new failures.
- Replay measured subsets and see the effect of an explicit export in the [interactive demo](https://jinseokim-a.github.io/mergecue/).
- Use text, Markdown, JSON or an offline HTML report from the CLI. Run the read-only GitHub Action with a list of PR numbers or local refs.
- Install from a Git tag or download a self-contained npm archive.

See [scope and limits](docs/design.md) for resolution behavior and guarantees.
