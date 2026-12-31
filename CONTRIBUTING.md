# Contributing to MergeCue

A small reproducer helps most. If an import is classified incorrectly, show the base files, each branch's changes, the order you chose and what your runtime or bundler did. Replace private paths and code with a synthetic example.

## Work locally

Use Node.js 22.13+ and Git 2.43+ on Linux or macOS.

```sh
git clone https://github.com/jinseokim-a/mergecue.git
cd mergecue
npm ci --ignore-scripts
npm run check
npm test
npm run demo
npm run build:demo
npm run test:browser
```

The browser check uses a locally installed Google Chrome through the development-only Playwright Core package. It runs the built HTML offline in light and dark mode at desktop and phone widths. The CLI does not require a browser. The test suite creates disposable Git repositories. GitHub adapter tests use local fixtures and synthetic credentials. Unit tests require no external service.

- For resolver changes, add a case to `test/graph.test.mjs` and an example that looks similar but must stay clear or uncertain.
- For isolation changes, exercise multiple occurrences, conflicts, and exhausted budgets in `test/rehearse.test.mjs`.
- For Git changes, verify working files, index, refs, object contents and timestamps stay unchanged.
- For report changes, run `npm run build:demo` and inspect `docs/index.html` offline at phone and desktop widths. Check all combinations and the fix switch. Keep the screenshot in sync.
- For a new check, explain when it should abstain. Keep finding identity stable across unrelated line shifts.

Send a focused pull request explaining the behavior and the checks you ran. Do not include real credentials, private repository reports or machine-specific paths.

## Reproduce a release archive

Run `npm ci --ignore-scripts`, `npm run check`, `npm test` and `node scripts/site.mjs --check`. Then run `npm run pack:release`. The generated archive bundles runtime dependencies only. Verify it from a separate empty directory using `npm install --offline --ignore-scripts /path/to/mergecue-0.3.0.tgz`.

## Incident tests

The ordinary test suite contacts only loopback fixtures and local Git repositories. The provider tests use a fixture adapter and synthetic input. The real Docker tests are opt-in. With a trusted local Docker daemon and the official `node:24-bookworm-slim` image already available, run `MERGECUE_DOCKER_TEST=1 npm test`. Linux CI loads the pinned image and runs these tests. Do not pass personal service state, secrets or deployment payloads to tests.

Regenerate both HTML files with `npm run build:demo`. Test the four incident stages, failed and uncertain evidence, long labels, and disconnect behavior before a release.

## Good first contributions

- Add a failing and a passing fixture for a resolver edge case from your project.
- Improve the explanation of an existing skip reason with an actionable example.
- Extend a translation that you can test against the current commands.
