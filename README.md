<div align="center">

# Software Factory

**Verified, human-approved pull requests from AI coding agents, with no write credentials in the agent's sandbox.**

Software Factory is an open-source, local-first orchestration and verification layer for developers and teams who run Claude Code, Codex, Gemini CLI, OpenCode or Pi and want every change tested in a clean sandbox and approved by a person before it merges.

[![CI](https://github.com/agentrail-co/software-factory/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/agentrail-co/software-factory/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![Status: pre-1.0](https://img.shields.io/badge/status-pre--1.0-orange.svg)](CHANGELOG.md)

[Quickstart](#quickstart) · [How it works](#how-it-works) · [Docs](#documentation) · [Contributing](#contributing) · [AgentRail](https://agentrail.co/?utm_source=github&utm_medium=readme&utm_campaign=software-factory)

<img src="docs/ui/screens/decision.png" alt="The Software Factory decision view: a reviewer approves one exact commit, with test, diff-limit, protected-path and secret-scan gate evidence from a fresh sandbox listed beside the agent's summary" width="880">

</div>

Coding agents can write the code, but you shouldn't give them your GitHub token, and "tests pass on my machine" from the agent's own sandbox isn't evidence. Software Factory runs the agent in an isolated sandbox with no credentials. It then re-runs your gates on the agent's commit in a fresh offline container and asks a person to approve that exact commit hash. Only then does a separate component, which the agent can't reach, open or merge the PR.

## Quickstart

You can see a run and the web UI in about two minutes. You don't need an API key, Docker or a GitHub App. You need **git**, **[Bun](https://bun.sh) ≥ 1.4.5** and **Node.js 24** (the repo's `.nvmrc` pins it; with nvm, run `nvm use`).

**1. Install and build the web UI**

```sh
git clone https://github.com/agentrail-co/software-factory.git
cd software-factory
bun install --frozen-lockfile
bun run web:build
```

**2. Simulate a workflow run.** This validates the repository's own `.factory/` configuration, then runs the deterministic workflow engine offline. Nothing runs and nothing is written.

```sh
bun packages/cli/src/bin.ts validate
bun packages/cli/src/bin.ts simulate --title "Fix typo in README"
```

<details>
<summary>Expected output</summary>

```text
factory validate: ok. 0 errors, 0 warnings in 14 files.
factory simulate: dev.issue-to-pr@2 (.factory/workflows/dev.issue-to-pr.yaml). Nothing runs and nothing is written.
work item: "Fix typo in README" in agentrail-co/software-factory
scenario: none (triage says low risk; every gate passes, every approval approves, every effect succeeds)

Stages:
   1. triage#1         agent
   2. (plan)           skipped: when_false
   3. (plan_review)    skipped: when_false
   4. implement#1      agent
   5. open_pr#1        effect
   6. review#1         approval
   7. mark_ready#1     effect
   8. merge#1          effect
   9. verify_live#1    verify_live

People:
  approve at review

Result: succeeded (completed)
...
replay: folding the log again gives the same run.
```

Add `--labels factory:high-risk` to see the `plan` and `plan_review` stages switch on, with a second human approval.

</details>

**3. Open the web UI with demo data**

```sh
bun packages/cli/src/bin.ts up --demo
```

Open **http://127.0.0.1:7347** to browse the approval inbox, gate evidence cards, run timelines and live updates. Press `Ctrl+C` to stop; demo data is discarded on exit. If the port is taken, pass `--port <n>`.

<details>
<summary>Expected output</summary>

```text
factory up: serving http://127.0.0.1:7347
  store:   in memory (demo data; discarded on exit)
  web app: /path/to/software-factory/apps/web/dist
Press Ctrl+C to stop.
```

</details>

Prebuilt release archives aren't published yet, so for now you install from source. Something not working? See [Troubleshooting](#troubleshooting).

## Why Software Factory

- **Deterministic gates first.** Tests, lint, typecheck, secret scanning, diff limits and protected-path rules run in a fresh offline verifier sandbox, never in the agent's own box, and fail closed.
- **No credentials in the sandbox.** Agents never receive GitHub tokens, deploy keys or upstream model API keys. Their traffic goes through scoped model, git and MCP gateways outside the sandbox, with deny-by-default egress.
- **Approvals bind to the exact artifact.** Every human approval is for one plan or commit SHA. Pushing new code makes the approval stale and shows the reviewer an interdiff.
- **Factory as code.** Workflows, gates, approval policies, CEL risk rules and Markdown agent instructions live in `.factory/`, with JSON Schema completion in your editor and `factory plan` diffs on pull requests.
- **Local first, then team.** Start with a single process and SQLite on your laptop. Add peer workers over Tailscale or Headscale, run the gates in GitHub Actions, or self-host the web app.

## How it works

```mermaid
flowchart LR
    A["Issue, PR, Slack<br/>or Linear item"] --> B["Triage and plan<br/>(sandboxed agent)"]
    B --> C{"Plan review<br/>(medium and high risk)"}
    C --> D["Implement<br/>isolated sandbox,<br/>deny-by-default egress"]
    D --> E["Deterministic gates<br/>fresh offline container"]
    E -- "a gate fails" --> D
    E --> F{"A person approves<br/>the exact commit SHA"}
    F --> G["Effector opens or merges the PR<br/>and watches post-merge CI"]
```

Each stage is recorded in an append-only event log, so you can replay any run and get the same result. Low-risk work skips the plan review, and the risk rules are CEL expressions you control.

**Verify-only mode.** You don't have to use the orchestrator. Verify-only mode runs the same gates and evidence cards as a required GitHub check on pull requests from *any* agent or person. See [`action/README.md`](action/README.md), or run `factory init --verify-only`.

**Agents and environments.** Drivers ship for Claude Code, Codex, Gemini CLI, OpenCode, Pi and ACP-compatible agents. Each agent runs with only the instructions, skills and MCP servers its task profile grants, never your own `~/.claude` or `~/.codex`. Docker is the sandbox locally, and Codex can also run over SSH.

## Use it on your own repository

- **Solo, issue to merged PR:** the [Solo Quickstart](docs/quickstart.md) covers running `factory init` in your repo, building the Docker egress gateway and runner image, connecting a GitHub App (`factory github-app create --preset 1b`) and merging an agent-authored PR with `factory up --agents`.
- **Gates only:** add the [GitHub Action](action/README.md) or run `factory init --verify-only`.
- **Team:** a coordinator with peer workers over a tailnet; Slack, Linear, Sentry and PagerDuty intake; a team directory, policies and group budgets; offline replicas. See the [Team Quickstart](docs/team-quickstart.md).
- **Self-hosted:** run `apps/hosted` locally or deploy it with the Render Blueprint. See [Deploy on Render](docs/deploy-render.md).
- **Mac app:** a menu-bar and desktop app for a local engine or a hosted server. See [apps/mac](apps/mac/README.md).

## Project status

Software Factory is **pre-1.0** (source version `0.2.0`, unreleased). The `factory/v1beta1` configuration schemas may still change before they're frozen. The workflow engine, gates, approvals and web UI are covered by unit and integration suites that run on both Node and Bun, plus a Docker red-team suite. Several integrations are still being qualified against live services. [CHANGELOG.md](CHANGELOG.md) lists current capabilities, known limitations and what is still to be checked live.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `bun run web:build` fails with ``SyntaxError: ... 'node:util' does not provide an export named 'styleText'`` | Node is older than 24. Run `nvm use` in the repo, or install Node 24, then rebuild. |
| `bun install --frozen-lockfile` fails | Check `bun --version`. This repo needs Bun 1.4.5 or later (`bun upgrade`). |
| `factory up` can't bind port 7347 | Another process is using it. Pass `--port <n>`. |
| Live agent runs fail at startup with a Docker or gateway error | Live runs need Docker plus the gateway and runner images. Follow the [Solo Quickstart](docs/quickstart.md); the quickstart above needs neither. |

## Documentation

| Guide | What it covers |
| --- | --- |
| [Solo Quickstart](docs/quickstart.md) | `factory init`, the Docker runner and egress gateway, the GitHub App, and your first live agent PR |
| [Team Quickstart](docs/team-quickstart.md) | A coordinator with workers over Tailscale or Headscale, Slack, Linear, Sentry and PagerDuty intake, the team directory and policies |
| [GitHub Action and verify-only mode](action/README.md) | Gates and config diffs on pull requests in GitHub Actions |
| [CLI reference](packages/cli/README.md) | `init`, `validate`, `plan`, `explain`, `simulate`, `replay`, `findings`, `up`, `github-app` and the CEL scopes |
| [Config examples](examples/README.md) | Valid `factory/v1beta1` configs for code, fanout, SRE, DevOps, performance and design workflows |
| [Mac app](apps/mac/README.md) | Building and testing the macOS app, and connecting it to a local engine, a team coordinator or a hosted server |
| [Deploy on Render](docs/deploy-render.md) | Running `apps/hosted` locally or on Render with SQLite or Postgres RLS |
| [Release and install channels](docs/release.md) | Packaging targets, planned installers, the Mac DMG and the runner image |
| [Operator runbooks](docs/runbooks/) | Coordinator restarts, offline workers, backups, upgrades and hosted operations |
| [Architecture plan](docs/architecture-plan.md) | System design, trust boundaries, the event log, sandboxes and the roadmap |
| [Decisions (ADRs)](docs/decisions/) | Architecture decision records |

## Contributing

Contributions are welcome. The configuration contracts are still moving until `v1beta1` is frozen, so issues and design feedback are especially useful right now. Good first areas are sandbox adapters, domain packs (workflow templates, gates and artifact renderers) and harness drivers for more agent CLIs.

```sh
source ~/.nvm/nvm.sh && nvm use   # Node 24
bun install
bun run check                     # lint, typecheck, tests on Node and on Bun
```

- Read [CONTRIBUTING.md](CONTRIBUTING.md). Commits need a DCO sign-off (`git commit -s`).
- [AGENTS.md](AGENTS.md) has the workspace rules, which apply to people and coding agents alike.
- Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md), not in a public issue.
- Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

If Software Factory is useful to you, star the repository to follow releases.

## License

[Apache License 2.0](LICENSE). Code copied from other projects keeps its own license, and [THIRD_PARTY.md](THIRD_PARTY.md) lists each one. The affectUI Pro components in `apps/web/src/components/ui/` are licensed by affectUI, not under Apache 2.0, and may not be copied out of this project; [NOTICE](NOTICE) has the details.
