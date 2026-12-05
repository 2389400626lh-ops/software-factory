# Perf pack

Install with `factory pack add packs/perf` after configuring the project for
`perf.optimize@1`. The pack pins its workflow, runners, profiles and artifact schemas in
`factory.lock`.

- Define `office-mac-mini` as a trusted VM pool with exclusive benchmark placement.
  Pin the bench image in the project's `.devcontainer/bench/devcontainer.json` and
  configure CPU controls for the deployment. The framing stage uses the project's
  `default` runner.
- Set up `perf-frame` and `perf-optimize` under `.factory/agents/` using the templates
  in `agents/`. The frame agent emits
  a `bench_spec` and a `yardstick_change`. The candidate agent reads the approved
  `bench_spec` and submits only a `candidate` git change. The project provides
  `make bench-check` to validate the harness and oracle and `make build` to build a candidate.
- The bench adapter loads the approved spec and pinned harness, oracle and baseline in
  trusted state. It verifies the public corpus and sealed holdout digests before launching
  either arm. Candidate code receives only the input selected by the trusted harness.
  The holdout custodian owns the private corpus and uses one shared durable
  `holdoutClaims` directory across workers. Every confirm attempt spends its version,
  including a failed or interrupted attempt. Rotate the sealed version before another attempt.
- After A/A and capped search, the installed confirmation measures the final fanout
  selection on the sealed holdout. Confirmation, review and merge use the same
  `candidate` artifact. The publish effector opens a draft pull request for review. Reviewers can open the metrics links on the evidence card to inspect the
  signed proof, baseline and candidate timings, and each raw guard observation.
- Configure the merge effector and the post-merge checks named in the workflow for the
  project.

The schemas in `schemas/` describe the approved `bench/spec` and the version 1 measurements
emitted by the Perf evaluator. Load the factory v1beta1 `common` and `domain` schemas to
resolve their references. The yardstick contains the holdout version and digest. Its private
corpus and samples stay on the verifier side until a confirmation is charged.
