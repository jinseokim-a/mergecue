# How a rehearsal works

MergeCue answers a narrow question. Does combining these committed changes, in this order, introduce a broken static relative import that was absent on the base?

1. Resolve the base and all candidates to immutable commit IDs. GitHub mode reads the PR metadata, fetches only those heads and the target branch with their histories, and verifies their IDs. Local mode never fetches.
2. Merge from left to right in a disposable bare repository. The reader can borrow Git objects. Commands that create merge trees and two-parent commits only see private copies of the needed objects. Git can otherwise update timestamps on shared objects. Fast-forwards, no-ops and conflicting merges are separate cases.
3. Read regular UTF-8 source blobs directly from each tree. Babel parses them into summaries of bindings, requests and exports. No project module is loaded. Unchanged summaries are reused, but path and export resolution run again against every tree.
4. For each relative runtime binding, resolve its target and follow re-exports. Two paths to the same defining file and binding agree. Two different bindings create ambiguity unless an explicit export takes precedence. A star never forwards a default. Cycles terminate by tracking each visited file and name.
5. Compare findings to the base by kind, file, literal specifier and requested symbol. Match equal line numbers first, then pair remaining occurrences in order. This tolerates line movement. Two indistinguishable errors that trade places can be conflated.
6. Check every subset through four candidates. For larger queues start with the base, single candidates and the full queue. Drop chunks, then drop one candidate at a time until no single removal reproduces the same finding or the shared budget runs out. Cache ordered merge prefixes.

## Interpreting JSON

`schemaVersion` is `1`. `base` and `candidates` record refs and commit IDs. GitHub reports also include `repository`. `baseline` contains existing issues and skips. `checks` contains every saved selection. `full` is the complete input sequence. `skipped` lists the full queue's coverage gaps. `findings` describes new issues in that queue.

- `verified` means every one-member removal from the reported set produced an analyzed, conflict-free snapshot without that diagnostic. It describes the detector's observations. A skipped matching relative request or an unparseable consumer cannot establish absence. A skip for an unrelated package or dynamic import does not invalidate the observation.
- `interaction` additionally requires at least two participants and no matching finding in the participating single checks. A smaller set elsewhere in the queue can produce the same diagnostic.
- `exhaustive` refers to subsets in the supplied order. Reordering branches may change merge results.
- `stats.files` counts input source files, including files with parser skips. `stats.imports` counts resolved or attempted relative bindings, or one request for a bare side-effect import, star or namespace. One statement can produce multiple checks or multiple skips.
- `status` is relative to the base. A `clear` result may include skips. `--strict` returns 2 for a clear queue with skipped checks or no supported files. A detected error or conflict takes precedence and returns 1.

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

## Report layout

Layout: The document scrolls vertically. The result summary comes first, followed by candidate selection and the selected result, then the recorded subsets, coverage and local-use instructions. Selection and results share a row on large screens and stack on phones. Long queues, diagnostics, subset listings and coverage details have their own bounded scroll regions. Branch names and paths wrap.

The demo's primary action is **Try the fix**. Readers first see the broken import, the branches that produce it and the proposed explicit export. Other reports prioritize replaying the exact checked combination. Rehearsal data is embedded as escaped JSON. The page never contacts a repository, runs candidate code or edits files. It leaves out sign-in, telemetry, automated merges and source uploads.
