<div align="center">

# Software Factory

**Open-source, local-first orchestration and verification for AI coding agents — zero write credentials in the sandbox, deterministic gates, and exact-commit human approvals.**

Run **Claude Code**, **OpenAI Codex**, **Gemini CLI**, **OpenCode**, **Pi**, or any **ACP** agent in isolated, deny-by-default sandboxes. Every change is re-verified in a fresh offline container and approved by a human on the exact commit SHA before a separate effector ever opens or merges a PR.

[![CI](https://github.com/agentrail-co/software-factory/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/agentrail-co/software-factory/actions/workflows/ci.yml)
[![License: Apache 2.0 (see NOTICE)](https://img.shields.io/badge/license-Apache%202.0%20(see%20NOTICE)-blue.svg)](NOTICE)
[![Status: pre-1.0](https://img.shields.io/badge/status-pre--1.0-orange.svg)](CHANGELOG.md)
[![Runtime: Bun + Node 24](https://img.shields.io/badge/runtime-Bun%201.4.5%2B%20%7C%20Node%2024-black.svg)](#quickstart)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](#contributing)

[2-Minute Quickstart](#quickstart) · [Security Model](#security-model-the-rule-of-two) · [How It Compares](#how-it-compares) · [Ecosystem](#supported-ecosystem) · [Docs](#documentation) · [AgentRail](https://agentrail.co/?utm_source=github&utm_medium=readme&utm_campaign=software-factory)

<img src="docs/ui/screens/decision.png" alt="The Software Factory decision view: a reviewer approves one exact commit, with test, diff-limit, protected-path and secret-scan gate evidence from a fresh sandbox listed beside the agent's summary" width="880">

</div>

---

## Why Software Factory?

AI coding agents can write code, but teams hit three hard walls when moving beyond interactive terminal chats:

1. **Credential blast radius.** Giving an autonomous agent your GitHub token, `~/.ssh`, `~/.claude`, or raw LLM API keys means one prompt injection can exfiltrate secrets or push directly to `main`.
2. **Untrusted self-verification.** "Tests passed in the agent's sandbox" is not evidence — an agent can weaken assertions, skip checks, or rely on dirty local state.
3. **Review fatigue and stale approvals.** Autonomous PR floods turn engineers into rubber stamps, and pushing new commits after review breaks trust.

**Software Factory solves all three with one opinionated architecture:**
> **Agents propose → Offline deterministic gates verify → People approve the exact commit SHA → Isolated effectors apply.**

- **Deterministic gates first.** Tests, lint, typecheck, `fail_to_pass`, secret scanning (gitleaks), diff limits, and protected-path rules run in a **fresh offline verifier sandbox** and fail closed.
- **No credentials in the sandbox.** Agents never receive GitHub tokens, deploy keys, or upstream model API keys. Traffic routes through scoped model, git, and MCP gateways outside the sandbox with deny-by-default egress.
- **Approvals bind to the exact artifact.** Every human approval is cryptographically bound to one plan or commit SHA. Pushing new code invalidates the approval and shows an interdiff.
- **Factory as code.** Workflows, gates, approval policies, CEL risk rules, and Markdown agent instructions live in `.factory/` with offline JSON Schema editor completion and `factory plan` diffs on PRs.
- **Start in 2 minutes with Verify-Only Mode.** Don't want a full orchestrator yet? Drop the [GitHub Action](action/README.md) or run `factory init --verify-only` to run deterministic gates and evidence cards on PRs from *any* agent or developer.
- **Local first, then team, then hosted.** One codebase scales from a single process + SQLite on your laptop, to peer workers over Tailscale/Headscale, to a self-hosted multi-tenant deployment.

---

## Security Model: The Rule of Two

No single component handles untrusted input, holds write credentials, **and** mutates external state.

| Boundary | Inside the Agent Sandbox | Outside the Sandbox (Coordinator & Effector) |
| --- | --- | --- |
| **Credentials** | **Zero** forge tokens, deploy keys, or upstream LLM API keys | Holds GitHub App keys, upstream model keys, and OAuth tokens in memory / KMS |
| **Network Egress** | Deny-by-default; reaches only scoped model, git, and MCP proxies | Enforces per-run token/dollar budgets, branch-scoped git pushes, and filtered MCP tool lists |
| **Host Isolation** | Run-owned config dir & throwaway `HOME` — never mounts `~/.claude` or `~/.codex` | Re-checks out the agent's commit in a **fresh offline verifier container** |
| **Mutations** | Can only propose code on `factory/<run>/…` branches | Opens/merges PRs **only** after all mandatory gates pass and a human approves the exact commit SHA |

Covered by a dedicated Docker red-team suite (`packages/redteam/`) that pits a simulated compromised agent against the real sandbox, egress gateway, git proxy, model proxy, and gates.

---

## Quickstart

See a full deterministic run and the approval web UI in **under two minutes** — no API key, Docker, or GitHub App required.

**Prerequisites:** `git`, **[Bun](https://bun.sh) ≥ 1.4.5**, and **Node.js 24** (`.nvmrc` pins it; with nvm, run `nvm use`).

**1. Clone, install, and build the web UI**

```sh
git clone https://github.com/agentrail-co/software-factory.git
cd software-factory
bun install --frozen-lockfile
bun run web:build
```

**2. Validate `.factory/` and simulate a workflow offline**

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

Add `--labels factory:high-risk` to switch on the `plan` and `plan_review` stages with a second human approval.

</details>

**3. Launch the approval inbox & run explorer with demo data**

```sh
bun packages/cli/src/bin.ts up --demo
```

Open **http://127.0.0.1:7347** to inspect the approval inbox, gate evidence cards, run timelines, and live SSE updates. Press `Ctrl+C` to stop (demo data is in-memory and discarded on exit). Pass `--port <n>` if `7347` is busy.

> Prebuilt release archives and `npm install -g agentrail-cli` are not published yet; install from source for now. See [Troubleshooting](#troubleshooting) if anything fails.

---

## How It Works

```mermaid
flowchart LR
    A["Issue, PR, Slack,<br/>Linear or Alert"] --> B["Triage & Plan<br/>(sandboxed agent)"]
    B --> C{"Plan review<br/>(medium / high risk)"}
    C --> D["Implement<br/>isolated sandbox,<br/>deny-by-default egress"]
    D --> E["Deterministic gates<br/>fresh offline container"]
    E -- "gate fails (retry)" --> D
    E --> F{"Human approves<br/>exact commit SHA"}
    F --> G["Effector opens/merges PR<br/>& watches post-merge CI"]
```

Every transition is recorded in an **append-only event log**, so any run can be replayed deterministically (`factory replay`) and audited. Risk tiers are governed by strict **CEL expressions** in `.factory/`.

---

## How It Compares

| Capability | Software Factory | Warp Factories | OpenHands | OpenAI Symphony | GitHub `gh-aw` | Vibe Kanban |
| --- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Open-source control plane** | Yes | No (hosted) | Yes | Yes | Yes | Yes |
| **Multi-harness** (Claude Code, Codex, Gemini, OpenCode, Pi) | Yes | Yes | Own loop | Codex-centric | Yes | Yes |
| **Zero write credentials in agent sandbox** | Yes | Partial | Partial | No | Yes (safe-outputs) | No |
| **Offline deterministic verifier sandbox** | Yes (fail-closed) | Advisory / CI | Own sandbox | Host / CI | Actions runner | No |
| **Exact-commit-SHA human approval binding** | Yes | No | No | No | PR review | No |
| **Local-first SQLite → Tailnet team → Self-hosted** | Yes | Cloud-centric | Docker / Cloud | Local daemon | GitHub Actions only | Local only |
| **Verify-only mode for PRs from *any* agent** | Yes | No | No | No | Partial | No |

---

## Supported Ecosystem

- **Agent harnesses:** Claude Code, OpenAI Codex, Gemini CLI, OpenCode, Pi, and ACP-compatible agents.
- **Forges:** GitHub (primary), plus opt-in adapters for GitLab, Bitbucket, Azure DevOps, and Forgejo.
- **Intake & approval channels:** Web UI, GitHub Reviews, Slack cards/commands, Linear, Jira, Microsoft Teams, Sentry, PagerDuty, mobile web push, and signed webhooks.
- **Sandboxes & compute:** Docker (local & remote), SSH, Kubernetes warm pools *(opt-in)*, and cloud sandbox adapters.
- **Clients & deployment:** CLI (`factory`), Web UI (`apps/web`), Self-hosted server (`apps/hosted` with SQLite or Postgres RLS), macOS desktop/menu-bar app (`apps/mac`), and mobile approval app (`apps/mobile`).

---

## Use It on Your Own Repository

- **Solo, issue to merged PR:** follow the [Solo Quickstart](docs/quickstart.md) (`factory init`, Docker egress gateway & runner image, `factory github-app create --preset 1b`, and `factory up --agents`).
- **Gates only (zero orchestrator lock-in):** add the [GitHub Action](action/README.md) or run `factory init --verify-only`.
- **Team mode:** coordinator + peer workers over Tailscale/Headscale, team directory, CODEOWNERS & separation-of-duties approvals, Slack/Linear/Sentry/PagerDuty intake, and offline replicas. See [Team Quickstart](docs/team-quickstart.md).
- **Self-hosted:** run `apps/hosted` locally or deploy with the Render Blueprint. See [Deploy on Render](docs/deploy-render.md).
- **Mac app:** menu-bar presence + native desktop shell for a local engine or hosted server. See [apps/mac](apps/mac/README.md).

---

## Project Status

Software Factory is **pre-1.0** (source version `0.2.0`, unreleased). The `factory/v1beta1` configuration schemas may still evolve before freeze. The workflow engine, gates, approvals, gateways, and web UI are covered by 6,700+ unit and integration tests running on both Node 24 and Bun, plus a Docker red-team suite. Several external service integrations are still being qualified live — see [CHANGELOG.md](CHANGELOG.md) for current capabilities, known limitations, and live qualification status.

---

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `bun run web:build` fails with `SyntaxError: ... 'node:util' does not provide an export named 'styleText'` | Node is older than 24. Run `nvm use` in the repo, or install Node 24, then rebuild. |
| `bun install --frozen-lockfile` fails | Check `bun --version`. This repo requires Bun 1.4.5 or later (`bun upgrade`). |
| `factory up` can't bind port 7347 | Another process is using it. Pass `--port <n>`. |
| Live agent runs fail at startup with a Docker or gateway error | Live runs require Docker plus the gateway and runner images. Follow the [Solo Quickstart](docs/quickstart.md); the 2-minute quickstart above needs neither. |

---

## Documentation

| Guide | What it covers |
| --- | --- |
| [Solo Quickstart](docs/quickstart.md) | `factory init`, Docker runner & egress gateway, GitHub App, and your first live agent PR |
| [Team Quickstart](docs/team-quickstart.md) | Coordinator + workers over Tailscale/Headscale, Slack/Linear/Sentry/PagerDuty intake, directory & policies |
| [GitHub Action & verify-only mode](action/README.md) | Deterministic gates and `.factory/` config diffs on pull requests in GitHub Actions |
| [CLI reference](packages/cli/README.md) | `init`, `baseline`, `validate`, `plan`, `explain`, `simulate`, `replay`, `findings`, `up`, `github-app`, `worker`, `runner`, `replica`, `relay`, `team`, `pack`, operator commands and CEL scopes |
| [Config examples](examples/README.md) | Valid `factory/v1beta1` configs for code, fanout, SRE, DevOps, performance, and design workflows |
| [Mac app](apps/mac/README.md) | Building and running the macOS app against a local engine, team coordinator, or hosted server |
| [Deploy on Render](docs/deploy-render.md) | Running `apps/hosted` locally or on Render with SQLite or Postgres RLS |
| [Release & install channels](docs/release.md) | Packaging targets, planned installers, Mac DMG, and runner images |
| [Operator runbooks](docs/runbooks/) | Coordinator restarts, offline workers, backups, upgrades, and hosted operations |
| [Architecture plan](docs/architecture-plan.md) | System design, trust boundaries, event log, sandboxes, and roadmap |
| [Decisions (ADRs)](docs/decisions/) | Architecture decision records |

---

## Contributing

Contributions are welcome — especially **sandbox adapters**, **harness drivers** for more agent CLIs, **built-in verification gates**, and **domain packs** (workflow templates, gates, and artifact renderers).

```sh
source ~/.nvm/nvm.sh && nvm use   # Node 24
bun install
bun run check                     # lint, typecheck, tests on Node and on Bun
```

- Read [CONTRIBUTING.md](CONTRIBUTING.md). Commits require a DCO sign-off (`git commit -s`).
- [AGENTS.md](AGENTS.md) documents workspace rules for both humans and coding agents.
- Report security vulnerabilities privately via [SECURITY.md](SECURITY.md) — never in a public issue.
- Everyone participating follows the [Code of Conduct](CODE_OF_CONDUCT.md).

If Software Factory helps you ship safer AI-authored code, **star the repository** to follow releases!

---

## License

[Apache License 2.0](LICENSE). Code copied from other projects keeps its own license, listed in [THIRD_PARTY.md](THIRD_PARTY.md). The affectUI Pro components in `apps/web/src/components/ui/` are licensed by affectUI, not under Apache 2.0, and may not be copied out of this project; see [NOTICE](NOTICE) for details.
