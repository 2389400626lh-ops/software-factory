import type { PlacementChecker } from "@agentrail/residency/contract";
import {
  type Notice,
  type NoticeKind,
  type NoticeScope,
  type NoticeStream,
  noticeSubject,
  parseNotice,
  token,
  validateNoticeStream,
} from "./notice.ts";

export interface BrokerNotice {
  readonly subject: string;
  readonly headers: { readonly "Nats-Msg-Id": string };
  readonly body: unknown;
}
export interface NoticeDelivery extends BrokerNotice {
  ack(): Promise<void>;
}
export type PublishAck = "stored" | "duplicate" | "full";

/** Bound to the provisioned tenant account and specified cell. The adapter must
 * enforce the supplied stream policy, return a server PubAck, and use explicit ACKs
 * on a durable with the exact subject filter and max_ack_pending = 1. */
export interface JetStreamClient {
  /** Trusted endpoint and account registration, independent of the requested scope. */
  readonly binding: Pick<NoticeScope, "tenantId" | "region" | "cellId">;
  /** Read the complete, unfiltered server configuration of the stream used by publish/pull. */
  readStreamConfig?(stream: NoticeStream): Promise<unknown>;
  publish(stream: NoticeStream, message: BrokerNotice): Promise<PublishAck>;
  pull(stream: NoticeStream, subject: string, durable: string): Promise<NoticeDelivery | undefined>;
}

/** The host atomically records the scoped receipt with verified cursor advancement
 * or completes an idempotent fenced HTTPS claim check. Raw broker data never reaches it. */
export interface NoticeConsumer {
  hasReceipt(scope: NoticeScope, receiptKey: string): Promise<boolean>;
  reconcile(scope: NoticeScope, notice: Notice, receiptKey: string): Promise<void>;
  /** Persist a poison delivery incident in-cell before removing it from this durable. */
  quarantine(scope: NoticeScope, reason: "invalid_notice"): Promise<void>;
}

export function createNoticeNotifier(options: {
  scope: NoticeScope;
  stream: unknown;
  placement: PlacementChecker;
  client: JetStreamClient;
}) {
  const scope = Object.freeze({ ...options.scope });
  const stream = validateNoticeStream(scope, options.stream);
  const { placement, client } = options;
  async function checkPlacement() {
    const { binding } = client;
    if (
      binding.tenantId !== scope.tenantId ||
      binding.cellId !== scope.cellId ||
      binding.region !== scope.region
    )
      throw new Error("Foreign notice broker");
    if (!token(scope.region) || !Number.isSafeInteger(scope.generation) || scope.generation < 0)
      throw new Error("Missing notice placement fence");
    const decision = await placement.verify({
      scope: { tenantId: scope.tenantId, teamId: scope.teamId },
      sink: "queue",
      targetCellId: scope.cellId,
      targetRegion: scope.region,
      expectedGeneration: scope.generation,
    });
    if (!decision.ok) throw new Error(decision.code);
    const p = decision.placement;
    if (
      p.tenantId !== scope.tenantId ||
      p.teamId !== scope.teamId ||
      p.cellId !== scope.cellId ||
      p.region !== scope.region ||
      p.generation !== scope.generation ||
      p.status !== "active" ||
      !p.allowedRegions.includes(scope.region)
    )
      throw new Error("Foreign or inactive notice placement");
  }

  async function checkedStream() {
    await checkPlacement();
    if (!client.readStreamConfig) throw new Error("Missing broker stream readback");
    const actual = validateNoticeStream(scope, await client.readStreamConfig(stream));
    await checkPlacement();
    return actual;
  }

  return {
    /** Compatible with core.dispatch. Throwing retains the committed notice row for retry. */
    async deliver({ request }: { request: unknown }): Promise<"stored" | "duplicate"> {
      const body = parseNotice(request);
      if (!body) throw new Error("Invalid outbox notice");
      const subject = noticeSubject(scope, body.kind);
      const ack = await client.publish(await checkedStream(), {
        subject,
        headers: { "Nats-Msg-Id": `${subject}.${body.id}` },
        body,
      });
      if (ack !== "stored" && ack !== "duplicate")
        throw new Error(`Notice publish refused: ${ack}`);
      return ack;
    },
    async consumeOne(kind: NoticeKind, consumerId: string, consumer: NoticeConsumer) {
      const subject = noticeSubject(scope, kind);
      if (!token(consumerId)) throw new Error("Invalid durable name");
      // JetStream durable names are local to the team's stream.
      const durable = `${kind}-${consumerId}`;
      const message = await client.pull(await checkedStream(), subject, durable);
      if (!message) return "idle" as const;
      // A long pull may span a placement move.
      await checkPlacement();
      const notice = parseNotice(message.body);
      if (
        !notice ||
        notice.kind !== kind ||
        message.subject !== subject ||
        message.headers?.["Nats-Msg-Id"] !== `${subject}.${notice.id}`
      ) {
        await consumer.quarantine(scope, "invalid_notice");
        await checkPlacement();
        await message.ack();
        return "rejected" as const;
      }
      const key = `${subject}.${consumerId}.${notice.id}`;
      if (!(await consumer.hasReceipt(scope, key))) await consumer.reconcile(scope, notice, key);
      await checkPlacement();
      await message.ack();
      return "processed" as const;
    },
  };
}
