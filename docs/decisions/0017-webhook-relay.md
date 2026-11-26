# ADR-0017: The hosted webhook relay

- **Status:** proposed
- **Date:** 2026-11-25
- **Task:** P2-00 · **Author:** design agent, Claude Opus 5.5
- **Plan sections:** docs/architecture-plan.md §5.9 (webhooks in local or peer mode, option 4), §5.1 (relay), §10 (webhook ingress risk)
- **Related:** ADR-0016 (intake adapters)

## Question

A coordinator on a Mac mini or a laptop has no public address, and it sleeps. Polling covers GitHub and Linear; Socket Mode covers Slack. Sentry and PagerDuty can only push. How does a relay accept their webhooks, keep them while the coordinator is away, and hand them over, without being able to read or forge them?

## Options considered

| Option | For | Against |
| --- | --- | --- |
| **Store-and-forward relay that seals each delivery to the coordinator's key; the coordinator pulls** (chosen) | The relay sees only ciphertext and sizes; it can't forge, because the provider's signature is checked at the coordinator over the original bytes; deliveries wait while the coordinator sleeps; no inbound port anywhere | A service to host; the relay can delay or drop |
| The relay verifies provider signatures itself | It could reject junk early | It would hold every customer's webhook secrets |
| Tailscale Funnel or Cloudflare Tunnel straight to the coordinator | No relay | Nothing is buffered while the coordinator sleeps; Funnel needs Tailscale's hosted control plane (ADR-0005: Headscale has none) |
| A WebSocket push from the relay | Lower latency | A long-lived connection per coordinator; pull fits the sync model (ADR-0013) and sleeping machines |

## Decision

**GO to build it, and to let teams self-host it (`factory relay serve`). The hosted deployment waits for the owner** (hosting, domain, abuse policy).

### Keys and endpoints

- **The coordinator makes one endpoint per source,** with two key pairs: X25519 to encrypt and Ed25519 to authenticate its pulls. It registers the public keys with the relay (`POST /v1/endpoints`) and gets back an endpoint id (128 random bits) and the URL to give the provider, `https://<relay>/h/<endpointId>`.
- **One endpoint per source** keeps a leaked URL or key to one source.
- **Registering needs a relay account token,** to limit abuse. How tokens are issued is the owner's hosting decision.

### Accepting a delivery

`POST /h/<endpointId>`, at most 1 MiB:

1. **Build the plaintext:** `{ receivedAt, headers, body }`, with headers lowercased, hop-by-hop headers dropped, and the body base64.
2. **Seal it with HPKE** (RFC 9180), base mode: DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-128-GCM. That suite has RFC 9180's test vectors (Appendix A.1).
   - `info = "agentrail-relay v1 " + endpointId`;
   - `aad` = the delivery's sequence number.
3. **Store** `{ seq, enc, ciphertext, size, storedAt }`.
4. **Answer 200.** For a JSON body of type `url_verification` (Slack's check), also echo its `challenge`. That is harmless, and Slack teams should use Socket Mode anyway.

### Handing over

- **Pull:** `GET /v1/endpoints/<id>/deliveries?after=<seq>&waitMs=<ms>`. It is a long-poll, signed with the endpoint's Ed25519 key over `method`, `path` and a timestamp, with a 5-minute window. The answer is `{ deliveries: [{ seq, enc, ciphertext }], next, dropped }`.
- **Ack:** `POST /v1/endpoints/<id>/ack { through }`. It deletes everything up to that sequence number.
- **Retention:** 7 days, or 1,000 deliveries and 50 MiB per endpoint. The oldest are dropped first and counted in `dropped`, so the coordinator can say "the relay dropped 3 deliveries while you were away".
- **On the coordinator:** open the delivery, then hand an `InboundDelivery { transport: "relay", receivedAt, headers, body }` to intake (ADR-0016):
  - the provider's signature is checked as for a direct webhook;
  - freshness is judged by the sealed `receivedAt`, since relayed deliveries are late by design;
  - redeliveries are dropped by delivery id, against the log, forever.

### Threats

| Threat | Outcome |
| --- | --- |
| The relay operator reads deliveries | No: HPKE to the coordinator's key |
| The relay forges a delivery | No: it doesn't hold the provider's secret, and the coordinator checks the signature over the original bytes |
| The relay replays an old delivery | Dropped: delivery ids are deduplicated against the log, forever |
| The relay delays, drops or reorders | Possible, as on any webhook path. Sequence gaps and `dropped` make drops visible. It can falsify `receivedAt` only to make a delayed delivery look fresh |
| A leaked endpoint URL | Anyone can post junk to it; it fails verification at the coordinator. The relay rate-limits each endpoint |
| A leaked coordinator key | Register a new endpoint and change the provider's URL |

### Implementation

- **A new package, `packages/relay`** (P2-05): the server (Hono, runtime-neutral), a storage interface with memory and SQLite adapters, the coordinator client, and the HPKE seal and open.
- **The crypto uses `node:crypto`:** X25519 key agreement, `hkdfSync` and AES-GCM, tested against RFC 9180's vectors on Node and on Bun. If Bun lacks a primitive, the fallback is WebCrypto behind an adapter twin, as AGENTS.md requires.

## Consequences

- **A team can run its own relay** on a $5 VM with `factory relay serve`. The hosted relay is the same code.
- **The architecture plan already lists the relay** as possibly commercial (§10, decision 1). It ships in this repository under Apache-2.0 unless the owner decides otherwise.

## Not verified

- **Bun's `node:crypto` support** for X25519 key agreement and `hkdfSync`.
- **Providers' delivery size limits and retry schedules** against the 1 MiB cap and the 7-day retention.
- **Hosting cost and abuse handling.** No deployment exists.

## Open questions

- **Hosting:** domain, provider, budget, account issuance, terms and privacy notice.
- **Retention:** should the relay keep deliveries for longer than 7 days for coordinators that are off for long?
