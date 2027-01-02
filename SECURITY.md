# Security and privacy

## Pull requests and deployments

PR rehearsal and import verification parse source without importing the target application or installing its packages. Use a maintained Git and Node.js on a resource-limited machine. A local Git checkout and its configuration must come from a source you trust.

The GitHub adapter contacts GitHub.com for the requested repository. Grant the optional `MERGECUE_GITHUB_TOKEN` read access to the resources you use. PR analysis needs contents and pull requests. Deployment import needs deployments. Keep tokens out of command arguments and remote URLs. Keep secrets out of untrusted checkouts and avoid privileged pull request triggers.

## Monitoring and data

Only monitor an endpoint you are authorized to check. Use a dedicated health URL without credentials. The probe performs a GET, accepts 2xx responses and reads a short `X-MergeCue-Version` header. It does not follow redirects or store response bodies. Never put secrets in the version header, service name or deployment metadata. Treat the endpoint as a source of signals. Confirm the cause independently.

Use a local state directory that only the operator controls. The optional dashboard binds to loopback with an opaque URL. Keep the printed URL private. The live page requests snapshots from its own origin. Saved HTML reports and offline demos make no automatic network requests. Treat reports as private, since they may identify services, file paths, refs, symbols, commits, failures and repairs.

## Repair boundary

`repair` and `watch --auto-repair` are opt-in AI operations. The provider receives the selected source file, relevant diagnostics, dependency filenames and exported names, and the optional selected test source. Assume that all of these can contain private data. The built-in credential checks are limited heuristics. Review the code and your provider's data policy before use. An automatic watch can send that path from a later matched release. Use a dedicated trusted service and provider. Only configure an executable you trust using `--ai-command` or `MERGECUE_AI_COMMAND`. It runs with your user permissions. MergeCue cannot control its behavior.

MergeCue launches the configured adapter without a shell in a temporary directory outside the checkout. It sets a temporary home, restricts the environment and sends requests over standard input. The adapter is responsible for authentication and any outbound requests. The generated edit cannot choose a new path or command. Import-only verification accepts a restricted change to a single import declaration and checks it again. Static checks cannot prove intended behavior. Inspect the generated patch before shipping it.

Runtime mode is available only with `--test`. This option executes the specified committed Node test and its imported code inside a constrained Linux Docker container. Use a trusted local engine and preloaded official `node:24-bookworm-slim` image. Dependency installation is not performed. The runner stages the regular-file snapshot, including package and data files, under a temporary read-only mount. It declines incomplete or unsafe trees, including symlinks, submodules and suspected credential paths. Known filename checks cannot identify every secret. Never test a commit containing credentials or private keys. The container has a non-root user, network isolation, resource limits and no Docker socket mount. These controls do not replace a dedicated disposable worker for untrusted code. MergeCue never falls back to executing the test on the host.

A successful response stores a private patch and metadata receipt. An optional `--branch` creates a new local Git ref and objects only. No automatic merge, remote push or production deployment is performed. A verified change may still be wrong. Review it and run your normal CI and deployment approval process.

## Reporting

For sensitive findings, use [GitHub private vulnerability reporting](https://github.com/jinseokim-a/mergecue/security/advisories/new). Include the affected release, operating system, Git and Node versions, minimal synthetic inputs and impact. Keep private repository data, live report URLs and credentials out of public issues.
