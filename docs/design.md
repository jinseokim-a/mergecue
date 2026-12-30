# How a rehearsal works

MergeCue answers a narrow question. Does combining these committed changes, in this order, introduce a broken static import that was absent on the base?

1. Resolve the base and all candidates to immutable commit IDs. GitHub mode reads the PR metadata, fetches only those heads and the target branch with their histories, and verifies their IDs. Local mode never fetches.
2. Merge from left to right in a disposable bare repository. The reader can borrow Git objects. Commands that create merge trees and two-parent commits only see private copies of the needed objects. Git can otherwise update timestamps on shared objects. Fast-forwards, no-ops and conflicting merges are separate cases.
3. Read regular UTF-8 source blobs directly from each tree. Babel parses them into summaries of bindings, requests and exports. No project module is loaded. Unchanged summaries are reused, but path and export resolution run again against every tree.
4. For each relative or mapped runtime binding, resolve its target and follow re-exports. Two paths to the same defining file and binding agree. Two different bindings create ambiguity unless an explicit export takes precedence. A star never forwards a default. Cycles terminate by tracking each visited file and name.
5. Compare findings to the base by kind, file, literal specifier and requested symbol. Match equal line numbers first, then pair remaining occurrences in order. This tolerates line movement. Two indistinguishable errors that trade places can be conflated.
6. Check every subset through four candidates. For larger queues start with the base, single candidates and the full queue. Drop chunks, then drop one candidate at a time until no single removal reproduces the same finding or the shared budget runs out. Cache ordered merge prefixes.

## Discovering open PRs

`--open` reads the repository default branch unless `--base` is specified. It asks GitHub for open PRs targeting that branch in ascending creation order, skips drafts and duplicates, and selects 1–20 candidates. The default is 4. At most five pages of 20 are inspected. A full final page can set `selection.truncated` even if the next page would be empty. This order is a preview and can differ from a configured GitHub merge queue.

Discovery and download are separate reads. A PR that changes its draft status or target during those reads invalidates an automatic selection. An older PR may retain a stale base SHA. If the metadata disagrees, MergeCue checks the live GitHub branch ref against Git's actual fetched tip. A mismatched head, a different branch, or an unconfirmed tip stops the run. All GitHub network operations are read-only.

## Planning a smaller queue

`--plan` keeps the same input order and check budget. With at most four candidates, the planner compares all subsets. For larger failing queues it checks single removals, shares these results with the isolation search, and examines larger retained groups first. It can prioritize participants in an observed conflict or regression when an entire layer will not fit. Every returned option has a matching `checks` entry with status `clear`, at least one source file and at least one retained ref. Partial checks are excluded with `--strict`.

The result includes at most three options of the largest size found. Equal-sized checked options prefer fewer skips, then earlier input refs. The output never changes the full-queue verdict. A later branch can repair an earlier failure, so checking fewer branches does not guarantee a better result.

## Interpreting JSON

`schemaVersion` is `1`. `base` and `candidates` record refs and commit IDs. GitHub reports also include `repository`. `baseline` contains existing issues and skips. `checks` contains every saved selection. `full` is the complete input sequence. `skipped` lists the full queue's coverage gaps. `findings` describes new issues in that queue.

- `verified` means every one-member removal from the reported set produced an analyzed, conflict-free snapshot without that diagnostic. It describes the detector's observations. A skipped matching request or an unparseable consumer cannot establish absence. A skip for an unrelated package or dynamic import does not invalidate the observation.
- `interaction` additionally requires at least two participants and no matching finding in the participating single checks. A smaller set elsewhere in the queue can produce the same diagnostic.
- `exhaustive` refers to subsets in the supplied order. Reordering branches may change merge results.
- `stats.files` counts input source files, including files with parser skips. `stats.imports` counts resolved or attempted relative and mapped bindings, or one request for a bare side-effect import, star or namespace. One statement can produce multiple checks or multiple skips.
- `status` is relative to the base. A `clear` result may include skips. `--strict` returns 2 for a clear queue with skipped checks or no supported files. A detected error or conflict takes precedence and returns 1.
- `selection` is present for automatic discovery. It records the mode, limit and possible truncation. The actual refs and SHAs are in `candidates`.
- `plan.options` lists `keep` and `defer` in the original order, plus each subset's `skippedCount`. With `--strict`, `plan.strict` is true. The full queue can itself be the only option. An empty options list means no eligible nonempty subset was found.
- `plan.optimal` means all larger groups were ruled out within the selected input. It does not mean all equal-sized alternatives were enumerated. If `false`, treat the result as the best observed subset. Planning is always included in the demo and optional for ordinary checks.

## TypeScript and JavaScript aliases

Every snapshot reads regular committed `tsconfig.json`, `jsconfig.json` and their dotted variants such as `tsconfig.base.json`. Variant files are only used through explicit local inheritance. The nearest ancestor configuration wins, with TypeScript preferred in the same directory. JSONC comments and trailing commas are accepted. Relative `extends` chains must point to available configs. No package is loaded and no configuration code runs.

For a bare import, an exact `compilerOptions.paths` key wins over a single-wildcard pattern. Among patterns the longest matching prefix wins. Substitutions are tried in order relative to the effective `baseUrl` or the file declaring the paths. The resolver checks a new snapshot even if only the config changed. Bare imports without a matching mapping stay external. Unresolved mappings get `unresolved-alias` because the real loader might find a package. Malformed, cyclic, unsupported and out-of-repository mappings cause skips.

In TypeScript files an ordinary import that appears exclusively in recognized type positions is reported as `implicit-type-import` unless an applicable `verbatimModuleSyntax: true` preserves runtime imports. A declaration that starts with `import type` or `export type` is erased. Under verbatim emission, an all-inline-type declaration such as `import { type Foo } from "./foo"` still checks that the module exists because its empty import survives. Mixed uses, shadowing and uncertain references are treated conservatively. This syntax-level check cannot infer every compiler setting or lexical scope.

## Boundaries

Git's built-in merge behavior can differ from a repository's custom merge drivers or a hosting provider's rebase or squash strategy. Use a complete local clone. The rehearsal excludes the working directory, index, symlinks, submodules, declarations and `node_modules`. It does not evaluate GitHub merge policies, CI, reviews, runtime values or TypeScript types.

Resolution tries an exact path, then common emitted names (`.js` to `.ts` or `.tsx` and `.mjs` to `.mts`), then extensionless and index candidates when appropriate. An ambiguous path is skipped. A bundler may resolve paths differently. Imports that exist only after code generation can produce missing-module reports. Use explicit `import type` and `export type`. Implicit type elision is compiler-dependent.

## Resource limits

| Limit | Behavior |
| --- | --- |
| 20 candidates and 120 distinct subset checks | Larger candidate lists are rejected. A budget-limited result can be unverified. |
| 2 MiB per source file, 64 MiB and 50,000 source paths per tree | Reject oversized Git snapshots. |
| 1,048,576 UTF-16 code units per file for parsing | Skip larger sources within the Git limit. |
| 250,000 objects and 1 GiB uncompressed private merge input | Stop the rehearsal when a limit is reached. |
| 60 seconds and 16 MiB of captured output per local Git command | Return an operational error. |
| 15 seconds and 2 MiB per GitHub API response, 120 seconds per Git fetch | Reject failed or inconsistent downloads. Git history itself has no byte quota. |

Alias resolution limits include 256 Ki source characters per config, 4 Mi characters of config input per snapshot, 32 inheritance levels, 1,024 mappings per paths object and 32 substitutions per mapping. Unsupported configs and exhausted budgets stay visible as coverage gaps.

## Report layout

Layout: The document scrolls vertically. The result summary comes first, followed by candidate selection and the selected result, then tested deferral options when enabled, recorded subsets, coverage and local-use instructions. Selection and results share a row on large screens and stack on phones. Long queues, diagnostics, subset listings and coverage details have their own bounded scroll regions. The full names wrap in the input list. The combination grid shortens long labels and keeps complete names in the accessible description.

The demo's primary action is **Try the fix**. Readers first see the broken import, the branches that produce it and the proposed explicit export. Other reports prioritize replaying the exact checked combination. Selecting a deferral option updates the checkboxes and result without changing the underlying queue or saved JSON. Rehearsal data is embedded as escaped JSON. The page never contacts a repository, runs candidate code or edits files. It leaves out sign-in, telemetry, automated merges and source uploads.
