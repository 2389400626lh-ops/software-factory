# GitLab and Bitbucket Cloud adapters

Construct `createGitLabClient` or `createBitbucketClient` with a trusted tenant, team, project,
source, HTTPS origin and immutable repository ID. Bitbucket Cloud also takes an immutable workspace
UUID. The broker supplies a credential per request. The clients reject redirects and pagination
outside the original repository collection.

Compose the client with `createGitLabForge` or `createBitbucketForge` from `@agentrail/intake`.
Verify before parsing. GitLab requires direct coordinator TLS and builds observations from the
bound API after checking the webhook token. Persist the observation's admission under its
`deliveryId` before advancing the poll cursor or acknowledging the delivery. Use separate secrets
per source. Resolve `forgeIdentity` against the directory using its stable provider identity.
Comment commands require the coordinator's normal authorization checks.

Pass the clients to `createGitLabEffectors` and `createBitbucketEffectors` from
`@agentrail/effectors`. Register them with the workflow scheduler so the ADR-0018 ambiguity wait
and outcome holds apply to lookup writes. Recovery markers are matched against the stable bot
identity and searched across open and resolved changes.

## Merge and revert

Merge requires an approval bound to the exact artifact and an authoritative `authorizeMerge`
implementation. The coordinator must verify separation of duties, required checks, branch
protection, and fast-forward configuration. On Bitbucket Cloud it must verify provider-enforced
source write, force-push and delete restrictions and durably fence factory pushes until the
outcome is known. Unresolved committers from `unresolvedCommitters` exclude approval until the
coordinator can establish provenance.

The merge permit records whether the configured policy accepts the ADR-0024 compatible
fast-forward base race or the destination is fenced. The adapters reread the base before
submission. The providers can accept a compatible concurrent base advance that still lands the
exact approved head. Policies requiring atomic base equality need a provider-fenced destination.

Revert calls a trusted `prepareRevert` Git backend to produce the inverse of the exact landed
change on a deterministic branch and the exact approved base. That backend must reconcile a
previous preparation after restart and verify the inverse before returning its SHA. The effector
opens a reviewable MR or PR. Landing it requires a new approval through the merge effector.

## Statuses

GitLab uses a deterministic job name bound to the commit, ref and pipeline. Bitbucket Cloud
upserts a deterministic build key on the exact commit using the same broker principal across
retries. Callers should deliver updates for a run stage in order and persist status receipts.
