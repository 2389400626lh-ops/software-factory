# Approvals: Exact-Artifact Binding, CODEOWNERS and Separation of Duties

In Software Factory, a person approves a specific artifact, identified by its content hash: a plan (`spec`), a code change (`change`), its gate evidence (`evidence`), or several together. The engine checks every decision against those hashes, strikes out earlier decisions when a new version of a bound artifact appears, and only lets an effect such as a merge run on the exact artifact that was approved.

This page covers agent runs. Verify-only runs have no approval stage: the approval is a person merging the pull request on GitHub (see [Verify-only mode](verify-only.md)).

## Declaring an approval

Approvals are declared in a workflow's `approvals:` block and used by stages. From [`examples/workflows/dev.issue-to-pr.yaml`](../examples/workflows/dev.issue-to-pr.yaml):

```yaml
stages:
  - { id: plan, kind: agent, when: "risk.tier != 'low'", outputs: [spec], approval: spec_review }
  # … implement (outputs: [change, evidence]) and its gates …
  - { id: review, kind: approval, policy: "{{ risk.tier == 'high' ? 'two' : 'one' }}" }
  - { id: merge, kind: effect, effector: github.merge_pull_request }

approvals:
  spec_review:                      # plan review: bound to the plan artifact's hash
    approvers: { resolver: requester }
    count: 1
    exclude: [agent]
    binds_to: spec
    decisions: [approve, request_changes, edit, reject]
    timeout: { remind_every: 8h, expire_after: 7d }
  one:                              # code review: bound to the change and its evidence
    approvers: { resolver: codeowners }
    count: 1
    exclude: [requester, agent, last_pusher]
    binds_to: [change, evidence]
    timeout: { remind_every: 8h, escalate_after: 48h, expire_after: 7d }
  two:
    approvers: { resolver: codeowners }
    count: 2
    exclude: [requester, agent, last_pusher]
    binds_to: [change, evidence]
    channels: [web]
    require: { view_artifact: true, reason: true }
```

The schema is [`schemas/v1beta1/approval-policy.schema.json`](../schemas/v1beta1/approval-policy.schema.json). The policy functions (who may decide, quorum, timers) are in [`packages/approvals`](../packages/approvals/README.md).

## Binding to the exact artifact

Each approval records `bindsTo`: a list of `{ name, hash }` pairs, one per artifact named in `binds_to`. For a code change, the artifact manifest also records the repository, the head commit, the branch, the base branch and the base commit.

The binding is enforced at three points:

1. **When a decision arrives.** The decision carries the bindings the reviewer saw. If they differ from the approval's, or any bound artifact has a newer version, the engine refuses it with `stale_binding`: "What you reviewed is no longer the current version: reload and look again." (`decideApproval` in [`packages/workflow/src/decide/approvals.ts`](../packages/workflow/src/decide/approvals.ts)).
2. **When an effect runs.** An effector that requires approval runs only if a satisfied approval is bound to the current hash of its input artifact (`satisfiedFor` in [`packages/workflow/src/decide/effects.ts`](../packages/workflow/src/decide/effects.ts)). Otherwise the run is blocked with `policy_denied` and a message naming the artifact and hash.
3. **At the forge.** The GitHub merge effector sends the bound head commit with the merge request (`sha` on the REST merge, `expectedHeadOid` on the merge-queue mutation, in [`packages/effectors/src/merge.ts`](../packages/effectors/src/merge.ts)), and stops with "head moved" if the pull request's head is a different commit. GitHub refuses the merge if the head changed in between.

A GitHub review counts only if it was submitted on the approval's exact head commit. An approval that binds more than the change (for example `[change, evidence]` plus a plan) cannot be decided by a GitHub review at all (`compound_binding`): a forge review attests to one git commit, not to a plan bound beside it.

## Invalidation when a new version arrives

When an agent retry, a push, or an edit produces a new version of an artifact, the engine records it with `supersedes: <previous hash>` and appends `approval.invalidated` (cause `new_artifact_version`) for every open or satisfied approval bound to the previous hash (`recordArtifact` in [`packages/workflow/src/decide/artifacts.ts`](../packages/workflow/src/decide/artifacts.ts)). The earlier decisions stop counting, the gates re-run on the new version, and the web app shows the item under "Changed since you approved" with an interdiff.

`approval.invalidated` has two other causes in the event schema: `approver_ineligible` (emitted by the hosted app when the approver is no longer eligible just before the approved change is applied; it then requests a fresh approval) and `base_changed` (in the schema; no emitter in this repository).

**Rebases.** The architecture plan allows an approval to carry over a clean rebase whose `git patch-id` is unchanged, and the event catalog, the projections and the web app's demo fixtures support an `approval.carried_over` event. The workflow engine does not emit `approval.carried_over` today, so in practice every new version of a bound artifact, a rebase included, invalidates the approval.

## CODEOWNERS

`approvers: { resolver: codeowners }` makes the owners of the changed paths the eligible approvers.

- `factory up` reads CODEOWNERS at the **base** commit of the change the approval binds, from the first of `.github/CODEOWNERS`, `CODEOWNERS`, `docs/CODEOWNERS` that exists (`CODEOWNERS_PATHS` in [`packages/cli/src/up-github.ts`](../packages/cli/src/up-github.ts)). A change that edits CODEOWNERS is reviewed by the owners listed at the base, not by the owners it proposes.
- Parsing follows GitHub's rules: the last matching pattern wins, a pattern with no owners leaves files unowned, `dir/*` matches direct children only, `@org/team` resolves through the team list, and email owners are ignored and reported (`parseCodeOwners` in [`packages/approvals/src/codeowners.ts`](../packages/approvals/src/codeowners.ts)).
- In team mode, an owner without approval rights in the directory is noted, and the policy's `fallback` applies when no eligible owner remains.
- An unsatisfiable policy is an error (`approval_unsatisfiable`) that lists each resolution step, who it found, and which exclusion removed them.

## Separation of duties

`exclude:` names who may not approve: `requester`, `run_initiator`, `agent`, `last_pusher`. When a policy omits `exclude`, all four apply. Beyond what the policy says, the engine always excludes (`excludedReviewer` in [`packages/workflow/src/decide/approvals.ts`](../packages/workflow/src/decide/approvals.ts)):

- the factory's own agent identity;
- anyone recorded as a contributor to the run;
- the last pusher, whenever the approval binds a `git/change` artifact, even if the policy does not list `last_pusher`.

Identities are compared as people, not as accounts. In solo mode, a person and a bot with the same GitHub login count as one account, so the factory acting with a person's token is excluded along with that person. In team mode, the directory's `samePerson` matches every bound identity (GitHub, Slack, tailnet), so a requester cannot approve their own run from a different channel.

If a counted reviewer later becomes a contributor to the run, their approval loses its authority: before a guarded effect, the engine records `approval.independence_lost` and reopens the approval stage.

A quorum needs enough **distinct** people across its groups; one person fills one seat only. `request_changes` and `reject` close the approval at once and always need a comment. `require.reason` makes `approve` and `edit` need one too.

## Channels

A policy's `channels:` limits where it can be decided. The allowed values are `web`, `github_review`, `slack`, `teams`, `mobile_push` (`ApprovalChannel` in the approval-policy schema). Every channel ends in the same coordinator call, which re-checks the bindings, eligibility and separation of duties.

| Channel | Where | What it can do | Extra limits in code | Verified against the live service |
| --- | --- | --- | --- | --- |
| `web` | The web app from `factory up` (Decision and Approvals tabs, Inbox) | Approve, request changes, edit, reject, with line comments | The web app adds friction by risk tier: medium needs the diff opened first; high also needs a typed reason and a second approver | No. Covered by browser checks on fixtures and the local server; the full issue-to-PR flow with a real GitHub App and a real model is listed as not yet verified in the [CHANGELOG](../CHANGELOG.md) |
| `github_review` | A review on the pull request the factory opened, read by `factory up --agents` ([`packages/cli/src/up-reviews.ts`](../packages/cli/src/up-reviews.ts)) | `APPROVED` and `CHANGES_REQUESTED`; comment-only reviews become guidance | Only on the approval's exact head commit; only each reviewer's latest substantive review counts; never for compound bindings; bot reviews are ignored | No. Recorded fixtures and a fake GitHub |
| `slack` | Block Kit cards over Socket Mode ([`packages/slack`](../packages/slack/README.md)) | Approve only; other decisions link to the web | Buttons only for low risk, when the policy's channels (if set) include `slack` and the policy needs neither a reason nor `view_artifact`; the Slack identity must be linked to a directory user with `/factory link` | No. Synthetic envelopes and a fake Slack server |
| `mobile_push` | The Expo app in [`apps/mobile`](../apps/mobile) against the hosted app ([`apps/hosted`](../apps/hosted)) | Approval decisions only | Refused for high-risk or unclassified runs; a medium-risk approval must list its channels explicitly; a non-approve decision needs a comment | No. Physical-device and store QA is pending ([mobile plan](mobile/plan.md)); web push on a phone is listed as not yet verified in the CHANGELOG |
| `teams` | Microsoft Teams Bot Framework callbacks in the hosted app (`apps/hosted/src/phase5-governance.ts`) | Approval decisions | Hosted app only | No |

## Where to look in the web app

- **Decision tab**: the binding (pull request, commit, artifact hash, base), the evidence above unverified claims, and whether you may decide.
- **Approvals tab**: quorum per group, who is excluded and why, every decision with its comment.
- **Inbox → Changed since you approved**: approvals struck out by a new version, with the interdiff.

The web app's fixture data includes a separation-of-duties case and a stale-approval case; the steps to try them are in [`apps/web/README.md`](../apps/web/README.md).

## Related

- [Security Model](security-model.md): the trust boundaries approvals sit inside.
- [Team Quickstart](team-quickstart.md): directory, roles and identity bindings for team mode.
- [Architecture plan](architecture-plan.md): the design of binding, gates and effects.
