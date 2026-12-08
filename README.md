# Software Factory

**Open-source, local-first orchestration and verification for AI coding agents** — part of **[AgentRail](https://agentrail.co)**.

Software Factory turns issues and pull requests into verified, human-approved changes without handing write credentials to an LLM. Coding agents (**Claude Code**, **Codex**, **Gemini CLI**, **OpenCode**, **Pi**) work inside isolated sandboxes, deterministic verification gates test every commit in a fresh offline container, a human approves the **exact commit hash**, and only then does a separate effector open or merge the PR.

Built for **solo developers and engineering teams** who want CI-grade verification gates, credential isolation, declarative `.factory/` workflows, and audit-ready human-in-the-loop approvals — running locally on a laptop, across team machines over a tailnet, in GitHub Actions, or self-hosted.

[Quickstart](#quickstart) · [How It Works](#how-it-works) · [Documentation](#documentation) · [AgentRail](https://agentrail.co)

---

## How It Works

### Issue to verified, merged PR — with zero write credentials in the agent sandbox

```text
GitHub Issue (label: factory)
  └─► Triage & Plan       sandboxed agent classifies risk & writes a plan
        └─► Plan Review   human approves plan (medium & high risk)
              └─► Implement   isolated sandbox with deny-by-default egress gateway
                    └─► Deterministic Gates   fresh offline container: tests, lint, typecheck,
                                              secret scan, diff limits, protected paths
                          └─► Exact-Hash Approval   approve the verified commit in Web UI, Slack, or GitHub
                                └─► Effector applies PR/merge + watches post-merge CI
```

Want to start smaller? **Verify-only mode** runs the same deterministic gates and evidence cards as a required GitHub check on PRs opened by *any* coding agent or human — no orchestrator required. See [`action/README.md`](action/README.md).

### What a run looks like

Run the deterministic workflow engine offline against a repository's `.factory/` configuration to see every stage, human checkpoint, and event before spending a token:

```sh
bun packages/cli/src/bin.ts simulate --title "Rotate session signing keys" --labels factory:high-risk
```

```text
Stages:
   1. triage#1         agent
   2. plan#1           agent
   3. plan_review#1    approval
   4. implement#1      agent
   5. open_pr#1        effect
   6. review#1         approval
   7. mark_ready#1     effect
   8. merge#1          effect
   9. verify_live#1    verify_live

People:
  approve at plan_review
  approve at review

Result: succeeded (completed)
...
replay: folding the log again gives the same run.
```

### Why Software Factory

- **Deterministic verification gates first:** Tests, lint, typecheck, secret scanning, diff limits, and protected-path rules run in a fresh offline verifier sandbox and fail closed.
- **Credential isolation:** Agent sandboxes never receive GitHub tokens, deploy keys, or upstream LLM API keys. Traffic passes through scoped model, git, and MCP gateways outside the sandbox.
- **Exact-artifact approvals:** Every human approval binds to the exact plan or commit SHA. Pushing new code automatically invalidates prior approval.
- **Factory as code:** Workflows, gates, approval policies, CEL risk rules, and Markdown agent instructions live in `.factory/` with JSON Schema editor completion and `factory plan` PR diffs.
- **One codebase, local to team:** Start as a single process with SQLite on your laptop, expand to peer workers over Tailscale/Headscale or HTTPS, or self-host the web app.

---

## Quickstart

Go from a fresh checkout to your first verified workflow run and live web UI in about **2 minutes** — no API key, Docker, or GitHub App required.

> **Release status:** Prebuilt release archives aren't published yet (current source version: `0.2.0`), so install from source below.

### Prerequisites

- **git**
- **[Bun](https://bun.sh) ≥ 1.4.5** — runs the CLI and workspace packages
- **Node.js ≥ 24** — required to build the web UI (`.nvmrc` pins `24`)

*(Docker and Go ≥ 1.24 are only needed when you move on to live sandboxed agent runs in the [full solo quickstart](docs/quickstart.md).)*

### 1. Clone, install, and build the web UI

```sh
git clone https://github.com/agentrail-co/software-factory.git
cd software-factory
bun install --frozen-lockfile
bun run web:build
```

*(If you use `nvm` and your default Node is older than 24, run `nvm use` before `bun run web:build`.)*

Verify the CLI works:

```sh
bun packages/cli/src/bin.ts --version
```

Success prints:

```text
0.2.0
```

### 2. Validate `.factory/` and run your first workflow

Validate the repository's `.factory/` configuration (schemas, references, CEL expressions, and workflow compilation) and execute your first deterministic workflow run:

```sh
bun packages/cli/src/bin.ts validate
bun packages/cli/src/bin.ts simulate --title "Fix typo in README"
```

Success looks like:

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

Try a high-risk label to see the `plan` and `plan_review` stages activate:

```sh
bun packages/cli/src/bin.ts simulate --title "Rotate session signing keys" --labels factory:high-risk
```

### 3. Start the local coordinator and web UI

Launch the local server with an in-memory demo store to explore the approval inbox, gate evidence cards, run timelines, and live streaming updates:

```sh
bun packages/cli/src/bin.ts up --demo
```

Success looks like:

```text
factory up: serving http://127.0.0.1:7347
  store:   in memory (demo data; discarded on exit)
  web app: /path/to/software-factory/apps/web/dist
Press Ctrl+C to stop.
```

Open **http://127.0.0.1:7347** in your browser (pass `--port <n>` if `7347` is already in use). Press `Ctrl+C` to stop; demo state is discarded on exit.

### 4. Next: run on your own repository

Ready to run live verification gates or sandboxed coding agents against your own GitHub repo?

- **Solo issue-to-PR setup:** Follow the **[Full Solo Quickstart](docs/quickstart.md)** to run `factory init` in your repo, build the Docker egress gateway and runner image, connect a GitHub App (`factory github-app create --preset 1b`), and merge an agent-authored PR via `factory up --agents`.
- **Verify-only mode (GitHub Action or local):** Run deterministic gates on pull requests opened by any agent or human — see [`action/README.md`](action/README.md) or run `factory init --verify-only`.
- **Team mode:** Connect peer worker machines over Tailscale/Headscale, add Slack/Linear/Sentry/PagerDuty intake, enforce team policies and group budgets, and browse offline replicas — see the **[Team Quickstart](docs/team-quickstart.md)**.
- **Hosted / Render deployment:** Run the hosted app locally or deploy with the Render Blueprint — see **[Deploy on Render](docs/deploy-render.md)**.
- **Mac app:** Run the native macOS menu-bar & desktop app against a local engine or a hosted Software Factory server — see **[Mac App](apps/mac/README.md)** (`bun run --cwd apps/mac dev -- --demo`, or `bun run --cwd apps/mac build` to package a `.dmg`).

---

## Documentation

| Guide | What it covers |
|---|---|
| [Solo Quickstart](docs/quickstart.md) | End-to-end setup for one repo: `factory init`, Docker runner & egress gateway, GitHub App, and first live agent PR |
| [Team Quickstart](docs/team-quickstart.md) | Multi-machine coordinator, workers over Tailscale/Headscale, Slack/Linear/Sentry/PagerDuty intake, team directory & policies |
| [GitHub Action & Verify-Only Mode](action/README.md) | Running deterministic verification gates and config diffs on PRs in GitHub Actions |
| [CLI Reference](packages/cli/README.md) | `init`, `validate`, `plan`, `explain`, `simulate`, `replay`, `findings`, `up`, `github-app`, and CEL scopes |
| [Config Examples](examples/README.md) | Valid `factory/v1beta1` configs for code, fanout, SRE, DevOps, performance, and design workflows |
| [Deploy on Render](docs/deploy-render.md) | Running `apps/hosted` locally or deploying to Render with SQLite or Postgres RLS |
| [Mac App](apps/mac/README.md) | Building, testing, and connecting the macOS app to a local engine, team coordinator, or hosted server |
| [Release & Install Channels](docs/release.md) | Packaging targets, installers (`get.agentrail.co`, npm, Homebrew, Winget), Mac DMG, and runner image |
| [Operator Runbooks](docs/runbooks/) | Coordinator restarts, offline workers, backups, upgrades, and hosted operations |
| [Architecture Plan](docs/architecture-plan.md) | System design, trust boundaries, event log, sandboxes, and roadmap |
| [Decisions (ADRs)](docs/decisions/) | Architecture Decision Records |
| [Changelog & Limitations](CHANGELOG.md) | Current capabilities, known limitations, and live-qualification status |
| [Design Partner Guide](docs/design-partners.md) | Four-week pilot guide for small engineering teams |

---

## Develop

```sh
source ~/.nvm/nvm.sh && nvm use   # Node 24
bun install
bun run check
```

Software Factory is under active pre-1.0 development; see [CHANGELOG.md](CHANGELOG.md) for current capabilities and known limitations, [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) for contributor guidelines, [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) for community standards, and [SECURITY.md](SECURITY.md) for reporting vulnerabilities.

## License

[Apache License 2.0](LICENSE). Code copied from other projects keeps its own license; [THIRD_PARTY.md](THIRD_PARTY.md) lists it. The affectUI Pro components in `apps/web/src/components/ui/` are licensed by affectUI, not under Apache 2.0, and may not be copied out of this project. [NOTICE](NOTICE) has the details.
