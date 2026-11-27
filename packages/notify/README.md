# Notifications and outbound webhooks

`@agentrail/notify` supplies routing, Web Push, and outbound webhook delivery for the
coordinator.

## Inbox notifications

Pass the projected Inbox item, a current `DirectoryView`, and channel rules to
`routeNotification`. Each result contains a channel and a notification for one user.
A rule without `kinds` matches all kinds. Overlapping rules produce one result per
user and channel.

Each assignee receives a notification. An item with no assignees uses its recorded owner. In team mode a user owner must be an
active directory user with that exact ID. A team owner or an explicit `group:…`,
`team:…`, or `role:…` owner reference expands through the directory. Use the
recorded Inbox owner for requester and fallback assignments, including those
described in ADR-0015. Resolve identities at intake before recording the owner.
Solo mode supports direct user owners.

`createFilePushSubscriptions` stores browser endpoints and keys in a coordinator-local
0600 file. Supply an existing private parent directory and access the file from
one coordinator process. Call `put` and `remove` with the user ID authenticated by
the server. A user can register up to 16 endpoints. The registration route replaces the oldest
in the same save that installs a new endpoint at the limit. An endpoint stays with
its owner until released. Each registration has its own ID. On HTTP 404 or 410, Web Push removes that registration if it still
exists. Other failures preserve it.

`createVapidSigner` takes the application's P-256 ECDSA private JWK and a contact
URI. Decode its base64url `publicKey` as bytes for the browser's
`applicationServerKey`. The notifier encrypts the run ID, item ID, and Inbox kind
with a fresh ECDH key and salt for each send, and uses a VAPID JWT scoped to the push
service's origin. The service worker can use the run ID to open the authenticated
web UI. The notifier declares `at_least_once`.

The composition root must supply a transport that checks DNS results against
factory-net's egress exclusions and connects only to an approved address.
Web Push and webhooks also check literal HTTPS targets before delivery. Loopback
fixtures using HTTP on `127.0.0.1` must explicitly enable `loopbackTest`.
Requests use manual redirects and a 10-second timeout signal.

[ADR-0015](../../docs/decisions/0015-users-roles-identity.md) ·
[RFC 8292](https://www.rfc-editor.org/rfc/rfc8292.html) ·
[RFC 8291](https://www.rfc-editor.org/rfc/rfc8291.html) ·
[RFC 8188](https://www.rfc-editor.org/rfc/rfc8188.html)

## Run state webhooks

For each configured destination, pass validated log events to
`runWebhookDelivery(destinationId, event)`. Give each destination a stable ID.
`run.created` reports the initial queued state. `run.status_changed` reports each
recorded transition, with the run ID, old and new status, and reason when present.
The projection is synchronous so the outbox can persist the returned delivery
ID and serialized JSON body in the same transaction as the event.

A sender posts the same body and ID on every attempt. `Webhook-Id` and
`Idempotency-Key` both carry that ID. `Webhook-Timestamp` carries the send time in
Unix seconds and `Webhook-Signature` carries the base64 HMAC-SHA256 prefixed with
`v1,`. The input is the UTF-8 prefix `id.timestamp.` followed by the exact body
bytes. Use a distinct secret per destination. Pass the raw secret bytes to the
sender and verifier. If the secret is distributed as a `whsec_` string, strip the
prefix and base64-decode the remainder first.

The sender declares `at_least_once`. The coordinator checkpoints the pending IDs,
bodies and attempt numbers before dispatch. Each destination sends independently.
After transport or HTTP failures, the coordinator retries with delays starting at
one second and doubling to a maximum of 60 seconds. It keeps trying for at least
24 hours from the first attempt, including across restarts.

After an unsuccessful attempt past that window, the coordinator logs the delivery
ID and retains the destination, exact body, ID, attempt count, times and final error
in `deadLetters` in the coordinator's private `people-outbox.json`. A removed
destination or invalid delivery also goes there. Operators can inspect that file
after restart. The standalone `sender.deliver(delivery, recordAttempt, signal)`
helper makes up to five attempts for transport errors, HTTP 408, 429 or 5xx.
The durable outbox calls `sender.attempt` directly.

### Receiver verification

Read the HTTP body as bytes and verify before JSON parsing.

```ts
const verify = await createWebhookVerifier(secretBytes);
const body = new Uint8Array(await request.arrayBuffer());
const result = await verify(request.headers, body);
if (!result.ok) return new Response(null, { status: 400 });

// Use result.id as the deduplication key before applying any side effects.
const event = JSON.parse(new TextDecoder().decode(body));
```

The verifier accepts up to eight candidate signatures. It accepts timestamps within five minutes in either direction and
returns the signed delivery ID. Receivers must deduplicate verified IDs across
retries and replays, including duplicates that arrive inside that time window.
Record the ID in the same transaction as the receiver's effect where possible.

[ADR-0018](../../docs/decisions/0018-coordinator-authority.md) ·
[Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md)

## Verification

With Node 24 active, run `bun run test packages/notify` and
`bun test packages/notify`. The HTTP tests use loopback receivers and the crypto
tests use published RFC examples.
