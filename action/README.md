# GitHub Action: verify AI-generated pull requests with offline gates

`action.yml` runs `factory gate run --pr <the triggering PR>` in a workflow: the factory's gates on the pull request, in a Docker verifier sandbox, with the gate summary published as the "Factory gates" check run and the run's ledger entry uploaded as a workflow artifact (`factory-ledger-<pr>-<run id>-<attempt>`) for `factory ledger import`.

- `examples/factory-gates.yml`: the workflow to copy into `.github/workflows/`. It runs on `pull_request_target`, so the workflow and the checkout come from the base branch, and asks for `checks: write` plus reads.
- `runner/Dockerfile`: the `factory-ci` runner image (Bun 1.4.5, Node 24, the workspace's packages), both base images pinned by digest.

Inputs: `pr` (default: the triggering PR), `token` (default: `github.token`), `isolation` (`docker`), `runner-dockerfile` and `runner-image` (build a runner image first, from the base checkout), `ledger-artifact`. Output: `exit-code` (0 satisfied or skipped, 1 failed, 2 usage, 3 error or inconclusive).

The pipeline, the configuration a repository adds, the exit codes and the security rules are in [`packages/verify/README.md`](../packages/verify/README.md).

Lint: `actionlint action/examples/factory-gates.yml` (it also checks the inputs against `action.yml`).

## Factory config check

Copy `examples/factory-config.yml` into `.github/workflows/` to review changes under
`.factory/`. In another repository, point the action reference at a full commit SHA
of the software-factory repository. The job checks out the PR base, installs that
trusted CLI, and fetches the proposed commit as Git objects. Keep the base checkout
throughout the job. The CLI validates the proposed configuration, compares it with
the base, and posts the diff and validation annotations as **Factory config** on
the proposed commit. The report is also available in the job summary.

To reproduce the check offline with both commits available locally, run
`factory plan --base <base-sha> --head <head-sha>`.
