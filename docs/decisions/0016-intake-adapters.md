# ADR-0016: Intake adapters for push sources

- **Status:** proposed
- **Date:** 2026-11-25 (revised in P2-00b after the [P2-R0 review](../reviews/p2-r0-design.md))
- **Task:** P2-00, P2-00b · **Author:** design agent, Claude Opus 5.5
- **Plan sections:** docs/architecture-plan.md §5.1 (intake sources), §5.9 (webhooks in local or peer mode), §5.6 (who acts for alerts), §9 Phase 2 (Slack, Linear `actor=app`, Sentry, PagerDuty)
- **Related:** ADR-0015 (identities), ADR-0017 (relay)

## Question

Phase 1's intake polls: GitHub issues and pull requests, and cron. Phase 2 adds sources that push: Sentry, PagerDuty, Linear and Slack. Their deliveries can arrive three ways:

- at a webhook route, when the coordinator is reachable;
- through the webhook relay;
- over Slack's Socket Mode.

What one shape lets every provider be written once, tested on recorded deliveries, and fed by any of those transports, so that a delivery can only ever start the work of the source it was proved for?

## Options considered

| Option | For | Against |
| --- | --- | --- |
| **A pure adapter per provider (`verify`, `parse`), then one shared matcher, with the verified source carried through** (chosen) | Each provider is a small pure module with fixture tests. Transports and matching are written once. Signatures are checked on the raw bytes, whichever way they came, and the source they were checked for travels with the result | Two steps instead of one |
| One handler per provider that verifies, matches and submits | Fewer types | Matching, admission and dedupe written four times; every handler needs the coordinator to test |
| Normalize everything to a generic "webhook" source with CEL filters only | Least code | No signature checks per provider; every user writes their own parsing in CEL |
| Match observations against every source of their type (the first design) | One matcher for many sources | A valid delivery for source A could start source B's workflow (P2-R0 H12) |

## Decision

**GO.** The contract is `packages/intake/src/contract.ts`.

### The pipeline

1. **A transport** produces an `InboundDelivery`: raw headers (lowercased), the raw body, when it arrived, and the one source it was addressed to (`sourceId`).
   - The webhook route is `POST /hooks/v1/:sourceId`. It runs on its own listener, never the browser API's, for when the coordinator is reachable (a VM, Tailscale Funnel, Cloudflare Tunnel).
   - The relay client (ADR-0017) knows the source each relay endpoint was registered for.
   - Slack's Socket Mode client (P2-26) doesn't take this path: see step 2.
2. **`IntakeAdapter.verify(delivery, secrets, now)`**, with the secrets of `delivery.sourceId` only:
   - checks the provider's signature over the raw bytes, with a constant-time comparison;
   - checks the times the provider signed, or the event's maximum age (below);
   - returns a `VerifiedDelivery`, bound to that source, with `auth: "signature"` and an `eventKey` taken from signed material.

   An unverified delivery is never parsed. The Socket Mode client builds a `VerifiedDelivery` itself, with `auth: "connection"`: the authenticated WebSocket is the proof. It is the only code that does.
3. **`IntakeAdapter.parse(verified)`** produces zero or more `IntakeObservation`s:
   - `source`: the id, the provider and how it was authenticated;
   - a dotted `type`, from the signed body;
   - `deliveryId = <sourceId>:<eventKey>`, with `:<n>` when one delivery yields several;
   - the subject's `externalId`, a title, a body and a URL;
   - the `actor`, as an ADR-0015 identity when the source names a person;
   - `fields` for the source's `filter` and `when`.

   A `reply` carries a synchronous answer when the provider needs one (Slack's URL challenge, a slash command's acknowledgement).
4. **The shared matcher** (P2-04, in `packages/intake`):
   - considers only the source in `observation.source.id`;
   - refuses a `connection` observation for a source not configured for Socket Mode, and a `signature` one for a source that is;
   - checks that the source's `type` matches, then applies `filter`, `when`, admission and the dedupe key, as Phase 1's issue intake does;
   - resolves the requester through `DirectoryView`.
5. **`Coordinator.recordIntake`** for every observation, matched or not, with its reason. **`Coordinator.submitWorkItem`** for each match. Both are idempotent by key: `deliveryId` and the dedupe key.
6. **The transport acknowledges only after step 5 has committed:** the HTTP answer, the relay ack (ADR-0017), the Socket Mode ack.
   - A crash before that is recovered by the provider's or the relay's retry.
   - A redelivery runs steps 2–5 again. `recordIntake` and `submitWorkItem` find their earlier records and change nothing, and a work item interrupted between the two is still submitted.
   - A redelivery is never short-circuited on "seen before" without running them.

### Secrets

- **Each source's secret lives in the coordinator's secret store,** never in `factory.yaml`: `factory intake secret set <source>`.
- **They are passed per call** (`SourceSecrets`, for one source). Several HMAC secrets may be live while one is rotated.

### Providers

From each vendor's documentation; none verified against a live account (see "Not verified").

| Provider | Signature | Signed time and maximum age | Event key | Type from | Transports | Requester |
| --- | --- | --- | --- | --- | --- | --- |
| Sentry (integration webhooks) | `sentry-hook-signature`: hex HMAC-SHA256 of the body, with the integration's client secret | Neither `sentry-hook-timestamp` nor `sentry-hook-resource` is signed, so neither counts. The age is checked against a time inside the signed body when the resource has one (P2-04 names the field per resource) | The issue or alert id inside the body, with the action; else the body's digest | The signed body's `action` and data. An unsigned `sentry-hook-resource` that contradicts it is `inconsistent` | webhook, relay | `system:sentry`: alerts act as the team bot (§5.6) |
| PagerDuty (v3 webhook subscriptions) | `x-pagerduty-signature: v1=<hex>[,v1=<hex>…]`: HMAC-SHA256 of the body; any listed signature may match (rotation) | `event.occurred_at` is in the signed body. It bounds the event's age (24 h by default), not the delivery's freshness | `event.id` | `event.event_type` | webhook, relay | `system:pagerduty` |
| Linear | `linear-signature`: hex HMAC-SHA256 of the body | `webhookTimestamp` in the signed body, within 60 s | `webhookId` and the entity's `id` and `updatedAt` from the body; else the body's digest | `type` and `action` | webhook only. Without a reachable coordinator, Linear is polled | The webhook's actor, as a `linear` identity |
| Slack (HTTP mode) | `x-slack-signature: v0=<hex>`: HMAC-SHA256 of `v0:<x-slack-request-timestamp>:<body>` | The timestamp, within 5 min | `event_id` (Events API) or, for interactions and commands, the body's digest | The body | webhook only | The `slack` identity |
| Slack (Socket Mode) | none: the authenticated connection is the proof | — | `event_id`, or the payload's digest | The payload | socket_mode | the same |

- **No unsigned header** may decide a delivery's type, its source or its dedupe key.
- **Maximum age** is per source (`filter.maxAge`), with the defaults above. An event older than that is refused as `stale` and recorded as rejected.

### Sources in factory.yaml

They use the existing `IntakeSource` fields; no schema change:

- **`type`** is the observation type.
- **`filter`** holds provider fields (`project`, `service`, `team`, `labels`, `channel`, `command`, `maxAge`). Its `repo` names the repository the work targets, as cron's `filter.repo` does today. A Slack source's `transport` (`socket_mode` or `webhook`, default `socket_mode`) says which proof it accepts.
- **`workflow`** names the workflow.
- **An unknown filter key is a configuration error,** as in Phase 1: intake fails closed.

### Admission

- **Alert sources** (`system:` requesters) need an explicit source; there is no person to check.
- **Person sources** (Slack, Linear) admit only directory users with the requester role (ADR-0015). An unbound Slack or Linear identity is recorded as rejected (`requester_not_admitted`), and Slack offers the link.
- **GitHub sources** keep their repository-role rule.

### Linear as an app (`actor=app`)

- **The factory is a Linear app user.** Assigning an issue to it, or mentioning it, starts work. The requester is the person who assigned or mentioned it.
- **Replies are effects, not intake.** Comments and agent activity back to Linear belong to P2-27 and its effector. Linear asks agents to acknowledge quickly; the effector does that, not the intake path.

## Consequences

- **The contract.** `InboundDelivery`, `SourceSecrets`, `VerifiedDelivery`, `VerifyResult`, `IntakeObservation`, `IntakeAdapter` and `ParseResult` are in `packages/intake/src/contract.ts`, exported from `@agentrail/intake`.
- **P2-04 builds** the four adapters, the shared matcher and their fixtures. The transports come later:
  - P2-26: Socket Mode, which builds `VerifiedDelivery` for Slack;
  - P2-05: the relay;
  - P2-34: the webhook route and the wiring.
- **Recorded deliveries are synthetic** until the owner's accounts exist. They are built from vendor documentation and marked so in each fixture's header.

## Not verified

- **Every signature and payload format above** comes from vendor documentation read at design time, not from a live delivery: Sentry's resource names and the time fields in its bodies, PagerDuty's v3 envelope, Linear's agent-session events, actor and `webhookId`, and Slack's Socket Mode envelope.
- **Whether Slack's Socket Mode retries reuse `event_id`.** Assumed; the payload digest is the fallback.
- **Sentry's reply deadline** for integration webhooks.

## Open questions

- **Should a Sentry or PagerDuty source be able to name a human requester** (the on-call engineer), so separation of duties excludes them? That needs an on-call resolver, which `approval-policy.schema.json` lists and Phase 2 doesn't build.
- **Teams on Slack Enterprise Grid** may need one Socket Mode connection per workspace.
