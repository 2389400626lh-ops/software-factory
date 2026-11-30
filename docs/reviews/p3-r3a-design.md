# P3-R3a cross-vendor design review of ADR-0024

- **Reviewer:** Claude
- **Reviewed:** [ADR-0024 · Hosted beta architecture](../decisions/0024-hosted-beta-architecture.md) at `92a9a5dd27f7227fe02abfa6766d64b727cc6404`
- **Disposition:** All findings resolved in the revised design. ADR-0024 is accepted for implementation subject to the existing prerequisites and release gates.

## High findings

| ID | Scope | Finding | Resolution |
| --- | --- | --- | --- |
| H1 | P3-35 | The portable bundle could fork the authority epoch across two targets. | Use ADR-0021 planned handoff. Retire durably with the exact pre-enrolled successor key and writer, export the retired tip with `targetInstallationKey`, and adopt with `how: "handoff"`. The same-bundle gate requires the second installation to refuse. |
| H2 | P3-33 | SSO could create a second user and let a forge author self-approve. | Require dual proof to link, admin authorization and journal entries for merges, and a proven binding on the change's forge before group-derived privilege activates. Check canonical and historical identities. Gate self-approval before and after linking. |
| H3 | P3-36 | GitLab and Bitbucket identities could collide with bare GitHub logins or lack directory bootstrap and contributor coverage. | Add namespaced stable IDs, provider-aware expansion and CODEOWNERS, and non-GitHub initialization. Require factory-only provenance or exclude unresolved contributors and hold approval. |
| H4 | P3-30 | State outside Postgres had no complete isolation plan. | Specify all side files, cursors, accepted heads, holds, join tokens and effector locks in a disposition table. The gate seeds identical IDs across tenants and sibling teams for every row. |

## Medium findings

| ID | Scope | Finding | Resolution |
| --- | --- | --- | --- |
| M1 | P3-30 | Serializable snapshots could cause avoidable serialization retries under contention. | Use READ COMMITTED with the per-team transaction advisory lock as the first statement after `set_config`. |
| M2 | P3-30 | Shared `sf_version` writes conflict with team-scoped migration. | Provision teams at version 4, keep deployment metadata migration-owned and disable legacy version/migration paths under hosted mode. |
| M3 | P3-30/32/33/34 | Credential routing lacked a pre-scope trust boundary. | Add a separate read-only lookup role with kind-separated credential hashes and scope-only results. Bind a device key to one scope and authorize inside it. |
| M4 | P3-31 | Arbitrary storage endpoints and customer-owned buckets risk SSRF and confused-deputy requests. | Allowlist S3/R2 origins and require per-tenant STS ExternalId and the signed expected-owner header for customer S3. Restrict R2 to platform buckets for beta given its owner-check limitation. |
| M5 | P3-31 | Envelope context could allow sibling-team substitution or revision replay. | Bind team and authoritative record revision in AEAD/KMS context, with a scoped CAS revision pointer and high-water mark. |
| M6 | P3-35 | Restore could expose expired or quarantined references, or leak staged data. | Refuse recovering, replica and filtered exports and unreplayed quarantined tombstones. Sweep before target reads and deny retention-lapsed references independently. Use precreated RLS tables and private scoped object staging, with cleanup and source-destruction runbook requirements. |
| M7 | P3-33 | Org changes were missing from team replay and independent audit. | Materialize org grants in affected team journals with revision-aware authorization and add a distinct chained, anchored org log. |
| M8 | P3-33 | Federation and stale grants left authorization gaps across channels. | Pin OIDC `hd`/`tid`, reject unsolicited SAML and comments in identity fields, and verify/extract from the same DOM. Bound SSO grants to 15 minutes across web, forge, device and MCP actions. |
| M9 | P3-36 | Merge preconditions and effector guarantees were underspecified. | Require GitLab expected `sha` and fast-forward-only, and Bitbucket immutable factory-only source with documented base-race parity. Declare a guarantee for each operation and require idempotent approval-bearing merge under ADR-0018 rule 6. |
| M10 | P3-37 | Billing could misattribute model usage and provider adjustments. | Meter at the platform proxy with key origin, account, versioned pricing and deterministic adjustment allocation. Bill zero for customer model keys and customer-bucket storage. |
| M11 | P3-34 | Customer-only key custody was ambiguous and hosted relay could accept token-auth sources. | Limit customer-controlled ingress to customer-run coordinators. The platform holds hosted recipient keys and refuses token-auth registration. |

## Low findings

| ID | Scope | Resolution |
| --- | --- | --- |
| L1 | P3-37 | Use `tenantId/teamId/id` sink keys and require durable lookup before late retry. |
| L2 | P3-37 | Omit fee and billed fields for BYO compute and enforce SQL NULLs with a CHECK. |
| L3 | P3-31 | Remove the blob envelope-key purpose and forbid presigned client URLs. |
| L4 | P3-34 | Set packet delivery ID to the spool sequence and use short-lived per-endpoint data keys for hosted relay packets. |
| L5 | P3-30 | Assert catalog coverage at boot, disallow app-visible views without `security_invoker` and split org writes into a separate scoped role. |
| L6 | P3-32 | Reap only persisted scoped placements, pin provider API origins and trigger cleanup on admin revoke or forget. |
| L7 | P3-33 | Permit a per-connection immutable SAML attribute as an alternative to persistent NameID and prohibit email selectors. |
| L8 | ADR-0024 | Add the explicit [Contracts](../decisions/0024-hosted-beta-architecture.md#contracts) delta table. |

## Verification scope

This revision defines design and acceptance criteria. Implementation evidence for the task gates and hosted beta exit is pending.
