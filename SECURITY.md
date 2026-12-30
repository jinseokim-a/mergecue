# Security and privacy

MergeCue parses potentially untrusted source text. It never imports target modules, runs their package scripts or invokes their test suites. Run a maintained version of Git and Node.js on an isolated, resource-limited runner when inspecting untrusted changes. Parsing and merging can consume significant disk, memory and CPU. A local clone and its Git configuration should come from a source you trust.

The GitHub adapter contacts only GitHub.com for the requested repository. It accepts an optional `MERGECUE_GITHUB_TOKEN`. Grant only read access to contents and pull requests. Never pass credentials as a command argument or a remote URL. Keep secrets out of untrusted checkout steps. Use a reviewed action revision and avoid privileged pull request triggers.

JSON, Markdown and HTML may reveal private file names, ref names, commit IDs, specifiers and symbol names. Treat reports like source code. The interactive report makes no automatic network requests.

## Reporting

For sensitive findings, use [GitHub private vulnerability reporting](https://github.com/jinseokim-a/mergecue/security/advisories/new). Include the affected release, operating system, Git and Node versions, a minimal synthetic example and the impact. Please keep secrets and private repository data out of public issues.
