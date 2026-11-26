# Changelog

This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.1.0] - Unreleased

### Added

- Run verification gates on pull requests from people or agents. Run them locally with a Docker verifier or in GitHub Actions and post an evidence card as a GitHub check.
- Start the coordinator and web app with `factory up`. Browse runs, gates, timelines, traces, approval requests, and acceptance and cost trends in Insights.
- Use `factory init` to detect project commands and write factory configuration. Validate it, inspect the execution plan, simulate a workflow, or replay a recorded run.
- Turn a labelled GitHub issue, a schedule, or a work item from the web app into a workflow run. Run Claude Code in Docker or Codex over SSH, open a draft PR, and review before merging.
- Set per-run budgets and see estimated costs before starting work.

### Security

- Verification and human approval bind to the exact change that will be applied. A change to the commit requires a fresh review.
- Docker agent sandboxes use an egress gateway. The model proxy uses per-run tokens, and the git proxy restricts writes to the run's branch.
- Gates check required checks, test commands, changes to protected files, diff size and secrets. The local red-team suite exercises the boundaries with recorded fixtures.

### Known limitations

- macOS binaries are signed ad hoc. Notarization is pending, so downloaded archives need `xattr -d com.apple.quarantine` before extraction.
- Native Linux and rootless Docker or Podman are lightly tested.
- No live model run has been recorded yet.
- The daily budget (`budgets.daily` in `factory.yaml`) is recorded but not enforced; per-run limits are. Budget admission comes in Phase 2.
- In solo mode nobody can waive a gate or settle an inconclusive one on your own issue: only the owner may waive, and separation of duties refuses the owner as requester. Guide the agent, re-run the gate, or cancel instead.
