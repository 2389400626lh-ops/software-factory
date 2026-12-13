# Contributor roadmap

Our first priority is making it easy to verify a change locally and understand the result. You can help with that using only fixtures. No model account, GitHub App, or cloud sandbox is required.

[Good first issues](https://github.com/agentrail-co/software-factory/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22) · [All help wanted](https://github.com/agentrail-co/software-factory/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22help%20wanted%22) · [Open pull requests](https://github.com/agentrail-co/software-factory/pulls)

## Start with one change

Check the issue for current status, linked PRs and test commands. If someone is already working on it, offer to reproduce the problem or review the fix. Otherwise, comment with your approach so others know what you are picking up.

| If you like… | Start here | What improves |
| --- | --- | --- |
| Documentation | [Walk a new contributor through a first PR](https://github.com/agentrail-co/software-factory/issues/82) | A fresh checkout leads to a passing test on both runtimes. |
| TypeScript and CLI output | [Show validation hints](https://github.com/agentrail-co/software-factory/issues/81) | A mistyped stage name comes with a suggested fix in the terminal. |
| Argument parsing | [Reject ignored gate flags](https://github.com/agentrail-co/software-factory/issues/78) | Users find out immediately when their chosen mode cannot save a ledger. |
| Sandbox tests | [Cover empty input](https://github.com/agentrail-co/software-factory/issues/79) | Every adapter has to close stdin even when there is nothing to send. |
| Project setup | [Handle npm projects without a lockfile](https://github.com/agentrail-co/software-factory/issues/80) | The generated runner instructions match the files a user has. |
| Streaming parsers | [Count UTF-8 bytes in JSONL](https://github.com/agentrail-co/software-factory/issues/83) | A multibyte line has the same limit regardless of chunk boundaries. This one takes a little more experience. |

## What to explore next

These are proposals for discussion. Open a [feature request](https://github.com/agentrail-co/software-factory/issues/new?template=feature_request.yml) with a concrete example before starting a larger change.

- **Make the first run easier.** Try the [demo](../README.md#try-the-demo) on a clean machine. Report the first confusing step with your OS, architecture, version, command and redacted output. A useful follow-up is a small regression test for that step.
- **Make gate failures easier to reproduce.** Pick one [built-in gate](../packages/gates/README.md) and compare a failing fixture with its evidence card. Can a reviewer identify what failed and rerun it locally? Propose one missing detail with sample output.
- **Test more agent and sandbox combinations.** Start with a sanitized event fixture for an [existing driver](../packages/harness/README.md) or a failing case in the [sandbox conformance suite](../packages/sandbox/README.md). Agree on the expected behavior before adding a provider or changing a shared interface.

## Getting a PR reviewed

Follow the [contributor guide](../CONTRIBUTING.md) and [workspace rules](../AGENTS.md). Keep one change per PR, run the issue’s focused checks and `bun run check`, and sign off each commit with `git commit -s`. Target `main`, link the issue, and include the commands and results in the [PR template](../.github/PULL_REQUEST_TEMPLATE.md).

Report vulnerabilities [privately](../SECURITY.md). Keep tokens, personal data and private repository URLs out of issues, fixtures and logs.
