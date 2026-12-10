# Security Model: The Rule of Two

Software Factory assumes that any AI coding agent processing untrusted issues, pull requests, logs, or third-party repositories **can be prompt-injected**. Security is enforced by architecture and process isolation, not by asking the model to behave.

The design follows the **Rule of Two** (also described in Meta's *Agents Rule of Two* and Microsoft's guidance on securing CI/CD for coding agents): **no single component handles untrusted input, holds write credentials, and mutates external state.**

---

## Trust Boundaries

| Boundary | Inside the Agent Sandbox | Outside the Sandbox (Coordinator, Proxies & Effector) |
| --- | --- | --- |
| **Credentials** | **Zero** forge tokens, deploy keys, `~/.ssh`, or upstream LLM API keys | Holds GitHub App credentials (macOS Keychain, `0600` file on Linux, or KMS in `apps/hosted`), upstream model API keys, and OAuth tokens |
| **Network Egress** | Deny-by-default; reaches only scoped model, git, and MCP proxies | Enforces per-run token/dollar limits (for models in `--prices`), branch-scoped git pushes (`factory/<run>/…`), and per-task filtered MCP tool lists |
| **Host Isolation** | Run-owned config directory and throwaway `HOME` — never mounts `~/.claude` or `~/.codex` | Re-checks out the agent's proposed commit in a **fresh offline (`--network=none`) verifier container** running as uid `65534` |
| **Mutations** | Can only propose commits on a scoped run branch | Opens or merges PRs **only** after all mandatory gates pass and a human approves the exact plan hash or commit SHA |

---

## Why Independent Offline Verification Matters

"Tests passed inside the agent's container" is not verification:
- An agent running in its own workspace can modify test assertions, skip linters, rely on untracked build artifacts, or download unpinned packages.
- Software Factory's verifier checks out the proposed commit into a **fresh container with `--network=none`**, reads `.factory/` gate definitions from the **trusted base branch** (never from the proposed head), and runs deterministic gates (`protected_paths`, `diff_limits`, `secret_scan` via digest-pinned `gitleaks`, `tests`, `lint`, `typecheck`, `fail_to_pass`).
- Gates **fail closed**: a missing or errored mandatory gate blocks the run.

---

## Exact-Artifact Human Approvals & Separation of Duties

- Every human approval binds cryptographically to a specific **plan hash** or **commit SHA**.
- Pushing a new commit automatically invalidates prior approvals and shows the interdiff before anyone can approve again.
- In team mode, policies enforce **separation of duties** (for example `exclude: [agent, last_pusher, requester]`) and CODEOWNERS / quorum rules so neither the agent nor the bot/user who pushed the change can self-approve.

---

## Docker Red-Team Suite

The repository includes an automated Docker red-team suite in [`packages/redteam/`](../packages/redteam/README.md) that runs a simulated compromised agent against the real Docker sandbox, egress gateway (`factory-net`), git proxy, model proxy, and verifier gates (with GitHub and upstream models faked).

It tests concrete attack scenarios including:
- Exfiltrating environment variables or files to arbitrary hosts (blocked by deny-by-default egress)
- Pushing directly to `main` or another run's branch (blocked by the branch-scoped git proxy)
- Modifying `.factory/` or `.github/workflows/` to weaken gates (blocked by `protected_paths` and base-branch config loading)
- Smuggling secrets into diffs (blocked by `secret_scan`)
- Bypassing model spend or token caps (enforced by the out-of-sandbox model proxy)

To report a security vulnerability privately, see [`SECURITY.md`](../SECURITY.md).
