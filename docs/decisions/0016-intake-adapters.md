# ADR-0016: Intake adapters for push sources

- **Status:** proposed
- **Date:** 2026-11-25
- **Task:** P2-00 · **Author:** design agent, Claude Opus 5.5
- **Plan sections:** docs/architecture-plan.md §5.1 (intake sources), §5.9 (webhooks in local or peer mode), §5.6 (who acts for alerts), §9 Phase 2 (Slack, Linear `actor=app`, Sentry, PagerDuty)
- **Related:** ADR-0015 (identities), ADR-0017 (relay)

## Question

Phase 1's intake polls: GitHub issues and pull requests, and cron. Phase 2 adds sources that push: Sentry, PagerDuty, Linear and Slack. Their deliveries can arrive three ways:

- at a webhook route, when the coordinator is reachable;
- through the hosted relay;
- over Slack's Socket Mode.

What one shape lets every provider be written once, tested on recorded deliveries, and fed by any of those transports?

## Options considered

| Option | For | Against |
| --- | --- | --- |
| **A pure adapter per provider (`verify`, `parse`), then one shared matcher** (chosen) | Each provider is a small pure module with fixture tests; transports and matching are written once; signatures are checked on the raw bytes whichever way they came | Two steps instead of one |
| One handler per provider that verifies, matches and submits | Fewer types | Matching, admission and dedupe written four times; every handler needs the coordinator to test |
| Normalize everything to a generic "webhook" source with CEL filters only | Least code | No signature checks per provider; every user writes their own parsing in CEL |

## Decision

**GO.** The contract is `packages/intake/src/contract.ts`.

### The pipeline

1. **A transport** produces an `InboundDelivery`: raw headers (lowercased), raw body, when it arrived, and which source it was addressed to.
   - The webhook route is `POST /hooks/v1/:sourceId`. It runs on its own listener, never the browser API's, for when the coordinator is reachable (a VM, Tailscale Funnel, Cloudflare Tunnel).
   - The relay client (ADR-0017) opens sealed deliveries.
   - The Slack Socket Mode client (P2-26) unwraps envelopes and acknowledges each within 3 s.
2. **`IntakeAdapter.verify(delivery, secret, now)`** checks the provider's signature over the raw bytes, with a constant-time comparison, and the signed timestamp's freshness. An unverified delivery is never parsed.
3. **`IntakeAdapter.parse(delivery)`** produces zero or more `IntakeObservation`s:
   - a dotted `type`;
   - a deterministic `deliveryId`;
   - the subject's `externalId`, a title, a body and a URL;
   - the `actor`, as an ADR-0015 identity when the source names a person;
   - `fields` for the source's `filter` and `when`.
   A `reply` carries a synchronous answer when the provider needs one (Slack's URL challenge, a slash command's acknowledgement).
4. **The shared matcher** (P2-04, in `packages/intake`):
   - finds sources whose `type` matches, then applies `filter`, `when`, admission and the dedupe key, as Phase 1's issue intake does;
   - resolves the requester through `DirectoryView`.
5. **`Coordinator.recordIntake`** for every observation, matched or not, with its reason. **`Coordinator.submitWorkItem`** for each match.
6. **The transport replies** after step 5. Every step is idempotent by delivery id, so a provider's retry after a slow reply lands once.

### Secrets

- **Each source's secret lives in the coordinator's secret store,** never in `factory.yaml`: `factory intake secret set <source>`.
- **It is passed per call** (`SourceSecret`). Several HMAC secrets may be live while one is rotated.

### Providers

From each vendor's documentation; none verified against a live account (see "Not verified").

| Provider | Signature | Freshness | Observation types | Requester |
| --- | --- | --- | --- | --- |
| Sentry (integration webhooks) | `sentry-hook-signature`: hex HMAC-SHA256 of the body, with the integration's client secret | `sentry-hook-timestamp` | `sentry.issue_created`, `sentry.issue_alert` (`sentry-hook-resource: event_alert`) | `system:sentry`: alerts act as the team bot (§5.6) |
| PagerDuty (v3 webhook subscriptions) | `x-pagerduty-signature: v1=<hex>[,v1=<hex>…]`: HMAC-SHA256 of the body; any listed signature may match (rotation) | `event.occurred_at` (unsigned, so informational) | `pagerduty.incident_triggered` | `system:pagerduty` |
| Linear | `linear-signature`: hex HMAC-SHA256 of the body | `webhookTimestamp` within 60 s | `linear.issue_created`, `linear.issue_labeled`, `linear.issue_assigned` (to the factory's app user, `actor=app`), `linear.agent_session` (the app mentioned or prompted) | The webhook's actor, as a `linear` identity |
| Slack (HTTP mode) | `x-slack-signature: v0=<hex>`: HMAC-SHA256 of `v0:<x-slack-request-timestamp>:<body>` | the timestamp, within 5 min | `slack.command`, `slack.message_action`, `slack.app_mention` | The `slack` identity |
| Slack (Socket Mode) | none: the authenticated connection is the proof (`SourceSecret.kind: "connection"`) | — | the same | the same |

### Sources in factory.yaml

They use the existing `IntakeSource` fields; no schema change:

- **`type`** is the observation type.
- **`filter`** holds provider fields (`project`, `service`, `team`, `labels`, `channel`, `command`). Its `repo` names the repository the work targets, as cron's `filter.repo` does today.
- **`workflow`** names the workflow.
- **An unknown filter key is a configuration error,** as in Phase 1: intake fails closed.

### Admission

- **Alert sources** (`system:` requesters) need an explicit source; there is no person to check.
- **Person sources** (Slack, Linear) need the requester role in the directory, or the directory's `defaultRole: requester` (ADR-0015).
- **GitHub sources** keep their repository-role rule.

### Linear as an app (`actor=app`)

- **The factory is a Linear app user.** Assigning an issue to it, or mentioning it, starts work. The requester is the person who assigned or mentioned it.
- **Replies are effects, not intake.** Comments and agent activity back to Linear belong to P2-27 and its effector. Linear asks agents to acknowledge quickly; the effector does that, not the intake path.

## Consequences

- **The contract.** `InboundDelivery`, `SourceSecret`, `VerifyResult`, `IntakeObservation`, `IntakeAdapter` and `ParseResult` are in `packages/intake/src/contract.ts`, exported from `@agentrail/intake`.
- **P2-04 builds** the four adapters, the shared matcher and their fixtures. Transports come later: P2-26 Socket Mode, P2-05 the relay, P2-34 the webhook route and the wiring.
- **Recorded deliveries are synthetic** until the owner's accounts exist, built from vendor documentation and marked so in each fixture's header.

## Not verified

- **Every signature and payload format above** comes from vendor documentation read at design time, not from a live delivery: Sentry's resource names, PagerDuty's v3 envelope, Linear's agent-session events and actor field, and Slack's Socket Mode envelope.
- **Whether Linear's `webhookTimestamp` tolerance (60 s) suits relayed deliveries.** A relay delivers late by design. ADR-0017 judges relayed freshness by the relay's sealed arrival time instead.
- **Sentry's reply deadline** for integration webhooks.

## Open questions

- **Should a Sentry or PagerDuty source be able to name a human requester** (the on-call engineer), so separation of duties excludes them? That needs an on-call resolver, which `approval-policy.schema.json` lists and Phase 2 doesn't build.
- **Teams on Slack Enterprise Grid** may need one Socket Mode connection per workspace.
