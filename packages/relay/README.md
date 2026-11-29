# Hosted webhook relay

Import `createHostedRelay` from `@agentrail/relay/hosted`. Supply a SQLite adapter
(`@agentrail/store/sqlite-node` or `@agentrail/store/sqlite-bun`), a persistent spool
path, and the public HTTPS origin. Serve `app.fetch` behind TLS. Call `close()` on
shutdown. Registration is a control-plane call made with a server-derived team
scope and the configured source's authentication mode. The HTTP app exposes
ingress, pull, and acknowledgement routes. Token-auth sources require direct
verified TLS at the coordinator.

- **Hosted ingress.** Supply a KMS provider for the relay purpose. Register a
  source with `mode: "hosted"`, a scoped endpoint ID, and a fresh Ed25519 pull
  public key. Give the returned URL to the webhook provider. The platform
  handles plaintext at ingress and authorized delivery. Use the returned
  `handle` as the coordinator's `relayClient` endpoint ID. The spool's hosted
  packets and wrapped DEKs are stored in SQLite.
- **Customer ingress.** Register a customer-run coordinator with
  `mode: "customer"`, a distinct Ed25519 upload public key, and the pinned
  recipient key ID. The customer's TLS receiver uses `sealCustomerEnvelope`
  from `@agentrail/relay/customer` with the original body, verification headers,
  and pinned X25519 public key. Send the returned JSON verbatim with
  `signedHeaders("POST", url, bytes, handle, uploadPrivateKey)`. Re-sign the
  same JSON on retry to preserve its upload ID. The customer coordinator uses
  `customerRelayClient` with its local recipient key lookup and the same scope.
  Keep the old endpoint and its recipient key available while its queue drains
  during rotation.

Both clients use the existing `process` contract. Verify provider signatures,
deduplicate provider redeliveries, and durably record admissions and reported
losses before advancing the signed acknowledgement. Spool sequences are
endpoint-local. The customer envelope binds the receiver's upload ID because
the spool assigns its sequence after receiving the ciphertext.
