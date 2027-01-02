# Incident response

MergeCue can poll a health endpoint, compare the first failing observation with successful releases and verify a one-file repair. All three operations can run on a single developer machine. No account is needed to monitor a local endpoint.

[Offline replay](https://jinseokim-a.github.io/mergecue/incidents.html) · [한국어](README.ko.md) · [Privacy and verification limits](../SECURITY.md)

## Explore a failure without a service

```sh
mergecue demo --incident --html incident.html
```

Open the file. The example simulates six healthy checks, a release, three HTTP 503 responses and a correction. **Inspect the fix** shows a recorded edit for the renamed export. The CLI checks that edit against a deterministic Git fixture. **Check recovery** shows the two subsequent successful probes. A verified patch alone never closes the incident.

The demo never contacts a model or health endpoint. Its timestamps and probes are illustrative. The JSON output contains the example frames and edit. A real report has no embedded source or patch.

## 1. Record successful releases

Set a stable pair of service and environment names. Use one pair per endpoint. Run this command after a successful deployment, from a clone containing the deployed commit.

```sh
mergecue deploy --service invoices --env production --version v1.4.1 --ref HEAD --repo .
```

`--ref` defaults to HEAD. Use the exact deployed commit when the checkout has moved. The version defaults to its full SHA. Record a historical time with `--at 2026-12-30T09:05:00Z`. Repeating the same version and commit without a new time is idempotent. Use a distinct `--id` for an intentional redeployment of identical code. Supplying different metadata under an existing ID is rejected.

You can instead import deployments from GitHub.com. This command reads the public Pages history of MergeCue.

```sh
mergecue deploy --service mergecue --env github-pages --github jinseokim-a/mergecue --limit 10
mergecue report --service mergecue --env github-pages
```

The importer checks up to 20 deployment records and up to 100 statuses per deployment. It uses the earliest observed success, including a success later marked inactive. A waiting, queued or failed deployment with no success is excluded. Check `truncated` for possible gaps. GitHub records use the full commit SHA as the version. Choose a repository and environment that identify a single service. Run the import again to pick up later deployments. A private repository needs a `MERGECUE_GITHUB_TOKEN` with read access to deployments.

## 2. Watch an endpoint

Your application should return `X-MergeCue-Version` on **both success and failure**. Use the same label as the deployment record, or its exact full commit SHA.

```js
response.setHeader('X-MergeCue-Version', process.env.RELEASE_VERSION);
response.writeHead(ready ? 200 : 503);
response.end();
```

Replace the URL below with an HTTP or HTTPS health endpoint you operate. The command runs in the foreground. Stop it with Ctrl+C. For a bounded check, add `--checks 12`.

```sh
mergecue watch --service invoices --env production \
  --url http://127.0.0.1:8080/health --port 0
```

The first line shows a private loopback URL. Open it on the same machine while the command is running. `--port 0` chooses a free port. Without `--port` the command only writes terminal events and local state. The browser reads a fresh snapshot about once a second and marks the last snapshot disconnected when the monitor stops.

| Option | Default | Meaning |
| --- | ---: | --- |
| `--interval-ms` | 5000 | Wait after each completed probe before starting the next, 100–3600000 ms |
| `--timeout-ms` | 3000 | Time allowed to receive response headers, 25–60000 ms |
| `--failures` | 3 | Consecutive failures to open an incident, 1–1000 |
| `--recoveries` | 2 | Consecutive successes to close it, 1–1000 |
| `--checks` | continuous | Stop after this many observations, 1–1000000 |
| `--format json` | text | Emit a stream of newline-separated JSON events |

Only 2xx responses pass. Redirects are not followed. Network failures and timeouts count. The probe never saves the response body or URL. URLs containing a query, fragment or embedded credentials are rejected. Version labels from the endpoint are limited to 128 ASCII characters, starting with a letter or digit and continuing with letters, digits, dots, underscores, plus signs or hyphens.

A bounded watch returns 0 if healthy, 1 if degraded, in an incident or recovering, and 2 on operational or repair errors. An interrupted watch returns 130. A running watch is needed to gather observations. This tool does not install a background service.

## 3. Review evidence

```sh
mergecue report --service invoices --env production --html report.html
mergecue report --service invoices --env production --format json > report.json
mergecue report --service invoices --env production --format markdown
```

Use `--force` to replace an existing HTML export. The JSON contains samples, deployments, incidents and repair metadata. Times in JSON use Unix milliseconds. The browser and terminal display UTC.

The matching rules use the time of the **first failure**, even if the alarm opens later.

- **Version** means the observed version or SHA matched the latest eligible deployment at or before that failure in the same service and environment.
- **Recent** means there was no version and a preceding release was observed within 24 hours. This is a timing clue.
- **Unknown** means there is insufficient or contradictory evidence, including a tie or a mismatch. A future deployment cannot explain an earlier failure.

A match does not prove causation. Check your application logs and other service dependencies. A rerun of the deployment import can add evidence after an incident has opened.

## 4. Verify a repair

The following commands are opt-in. They send selected source text to an AI provider. Read the [privacy notes](../SECURITY.md) before using private code.

Pass the absolute path of a trusted executable with `--ai-command`. To reuse it, set `MERGECUE_AI_COMMAND` in your local shell. The explicit flag takes precedence. If no adapter is configured, a new repair stops before requesting an edit. Applying an existing verified patch with `--branch` works without a provider. Checking pull requests, monitoring alone, reading reports and replaying examples do not call the adapter.

Supply the actual incident ID from the report. The incident must still be failing and have an exact deployment match. A local clone containing that immutable SHA is required. The deployed revision can differ from the currently checked-out branch.

```sh
mergecue repair --service invoices --env production \
  --incident incident-1798621510000 --repo . --file src/invoice.mjs \
  --ai-command /absolute/path/to/adapter
```

The default import check requires a fully checked consumer with an existing static import failure. It allows one change to the failing import, preserving local binding names. It re-runs the analyzer and rejects new errors or coverage gaps. The check does not establish business logic correctness.

On success a private patch and receipt are stored. Inspect the printed patch path. To create a local `mergecue/fix-…` branch based on the deployed SHA, append `--branch`. A retry can reuse a verified patch after rechecking it. A previously written branch is reconciled only when its commit and patch match. The command never checks out the branch, stages your work, pushes, merges or deploys.

### Runtime regression mode

For a logic bug, add `--test test/pricing.test.mjs`. The selected test must already be committed in the deployed revision and must be runnable in Node 24 without dependency installation. Prepare the official Docker image once on a trusted local Docker engine.

```sh
docker pull node:24-bookworm-slim
mergecue repair --service invoices --env production \
  --incident incident-1798621510000 --repo . \
  --file src/pricing.mjs --test test/pricing.test.mjs --branch \
  --ai-command /absolute/path/to/adapter
```

The same selected test must fail before inference and pass afterward with the same test count. Missing tests, skipped tests, startup failures, timeouts and inconsistent summaries are rejected. This mode sends the test source and selected application file to the provider. It needs a local Docker daemon with the standard socket. The CLI never pulls an image itself or falls back to host execution.

### Trigger on a failing service

```sh
mergecue watch --service invoices --env production \
  --url http://127.0.0.1:8080/health --port 0 \
  --auto-repair --repo . --file src/invoice.mjs --branch \
  --ai-command /absolute/path/to/adapter
```

Only add `--auto-repair` if you approve sending that specific file from a matched deployed revision to the configured provider. Provider usage limits and charges can apply. Select a regression test with `--test` when needed. An unmatched incident is deferred. If a matching deployment is later imported, the next failing probe can start verification. The monitor does not retry failed AI calls indefinitely. An explicit `repair` command can retry a failed attempt.

### Adapter protocol

A trusted executable receives one UTF-8 JSON request on stdin containing `schemaVersion`, `instructions` and `context`. The context includes the selected file name and source, import diagnostics, relevant export names and optional test file and source. Return exactly one JSON object containing two nonempty strings. The original fragment must occur once.

```json
{"before":"import { format } from './money.mjs';","after":"import { formatCents as format } from './money.mjs';"}
```

The adapter cannot choose the target path through the protocol. It runs as a trusted local program in a temporary directory with a small environment. Configure its own credentials separately. Model responses are untrusted until independently checked.

## Storage and lifecycle

Every command accepts `--state DIR` except the replay. By default data lives in `$XDG_STATE_HOME/mergecue` or `~/.local/state/mergecue`. Keep the directory on a local POSIX filesystem. The service and environment choose an independent state directory. Use the same path and identifiers across commands. Separate CI runners need an explicit way to share history, or use the GitHub importer from the monitoring host.

A scope retains up to 500 deployments, 100 incidents, 100 repair records and 60 recent probes. Historic evidence may reserve older records. When pruning makes a match uncertain, MergeCue abstains. Pending claims expire after 15 minutes and are reconciled when state is accessed. The metadata limits do not delete saved patch files. Manage patch retention according to your code's sensitivity.
