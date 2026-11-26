/**
 * Intake from push sources (ADR-0016): webhooks, Slack Socket Mode and the hosted relay. Owned by
 * the lead (docs/phase-2/plan.md, P2-00). Don't change it in a task branch; ask in your report.
 *
 * Every push delivery takes one path, whatever carried it:
 *
 *   transport (webhook route | relay client | Socket Mode) → `InboundDelivery`
 *     → `IntakeAdapter.verify` (the provider's signature, over the raw bytes)
 *     → `IntakeAdapter.parse` → `IntakeObservation`s
 *     → the shared matcher (source `type` and `filter`, `when`, admission, dedupe key; the
 *       requester resolved through `DirectoryView`)
 *     → `Coordinator.recordIntake` for every observation, and `Coordinator.submitWorkItem` for
 *       each one that matches.
 *
 * Adapters are pure: no I/O, no clock (the caller passes `now`), no secrets kept. Polling sources
 * (GitHub issues, cron, Linear's fallback poller) produce the same observations without the
 * delivery step.
 */
import type { Identity } from "@agentrail/contracts";

/** One inbound delivery, exactly as it arrived. Signatures cover the raw bytes, so keep them. */
export type InboundDelivery = {
  /** How it arrived. Relay deliveries were sealed at the relay and opened by the coordinator. */
  transport: "webhook" | "relay" | "socket_mode";
  /** The configured source it was addressed to (the webhook route's `:source`), when known. */
  sourceId?: string;
  /**
   * When it arrived (ms since the epoch): at the coordinator for `webhook` and `socket_mode`; at
   * the relay, as sealed inside the ciphertext, for `relay` (ADR-0017).
   */
  receivedAt: number;
  /** Header names lowercased. Socket Mode deliveries carry none. */
  headers: Record<string, string>;
  body: Uint8Array;
};

/** What a source's signature is checked with. Kept by the coordinator, passed per call. */
export type SourceSecret =
  /** One or more HMAC secrets (several while a secret is rotated). */
  | { kind: "hmac"; secrets: string[] }
  /** Socket Mode: the authenticated WebSocket is the proof; there is no per-message signature. */
  | { kind: "connection" };

export type VerifyResult =
  | { ok: true }
  | {
      ok: false;
      code:
        | "missing_signature"
        | "bad_signature"
        /** The signed timestamp is outside the provider's window. */
        | "stale"
        /** The adapter can't verify this transport or delivery kind. */
        | "unsupported";
      message: string;
    };

/** A person or app on the source's side, before the directory resolves it. */
export type ExternalActor = {
  /** Set when the source names a person the directory can bind (ADR-0015 identity kinds). */
  identity?: Identity;
  /** The source's own id for the actor, when `identity` can't express it. */
  externalId?: string;
  displayName?: string;
  /** A bot or integration, such as Sentry itself or another Linear app. */
  bot?: boolean;
};

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** One thing that happened at a source, ready for matching. */
export type IntakeObservation = {
  /**
   * The source type, a dotted name the factory's intake `type` matches: for example
   * `sentry.issue_alert`, `pagerduty.incident_triggered`, `linear.issue_assigned`,
   * `slack.command`.
   */
  type: string;
  /**
   * Deterministic for the same event at the source, so a redelivery (a provider retry, a relay
   * replay) is recognised and recorded once.
   */
  deliveryId: string;
  /** The source's id for the subject: the Sentry issue, the PagerDuty incident, the Linear issue. */
  externalId: string;
  title: string;
  body?: string;
  url?: string;
  /**
   * Who caused it. Alert sources (Sentry, PagerDuty) have no person: the requester becomes the
   * source's system principal, as §5.6 says alerts act as the team bot.
   */
  actor?: ExternalActor;
  /** "owner/name", when the source names a repository or its configuration maps one. */
  repo?: string;
  labels?: string[];
  /** What a source's `filter` and `when` read, under `event.*` in CEL. Source-specific. */
  fields: Record<string, Json>;
  /** When it happened at the source (RFC 3339), when the source says. */
  occurredAt?: string;
};

/** An immediate answer some sources need before anything is matched. */
export type AdapterReply = {
  status: number;
  headers?: Record<string, string>;
  body?: string;
};

export type ParseResult =
  | { ok: true; observations: IntakeObservation[]; reply?: AdapterReply }
  | { ok: false; code: "malformed" | "unsupported_event"; message: string };

/**
 * One provider's push intake. Verify first, then parse; never parse an unverified delivery.
 * Every verifying comparison is constant-time.
 */
export interface IntakeAdapter {
  /** The provider, such as `sentry`, `pagerduty`, `linear`, `slack`. */
  readonly provider: string;
  /** The source types it produces. */
  readonly types: readonly string[];
  verify(delivery: InboundDelivery, secret: SourceSecret, now: number): VerifyResult;
  /**
   * Zero or more observations. An event the factory doesn't act on (a Sentry issue resolved) is
   * `ok` with none. `reply` carries a synchronous answer: Slack's URL verification challenge, a
   * slash command's acknowledgement.
   */
  parse(delivery: InboundDelivery): ParseResult;
}
