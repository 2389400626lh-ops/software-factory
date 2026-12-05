import type { BrokerNotice, JetStreamClient, NoticeStream, PublishAck } from "../src/index.ts";

/** Broker state survives notifier restarts. Each durable has its own explicit ACK cursor. */
export class Loopback {
  streamOverrides: Record<string, unknown> = {};
  connectAccount(binding: JetStreamClient["binding"], config: unknown): JetStreamClient {
    return {
      binding,
      readStreamConfig: async () => Object.assign({}, config, this.streamOverrides),
      publish: this.publish.bind(this),
      pull: this.pull.bind(this),
    };
  }
  readonly messages: BrokerNotice[] = [];
  readonly acknowledged = new Map<string, Set<BrokerNotice>>();
  calls = 0;
  online = true;
  loseAck = false;
  capacity = 10;
  private connect() {
    this.calls++;
    if (!this.online) throw new Error("broker stopped");
  }
  async publish(stream: NoticeStream, message: BrokerNotice): Promise<PublishAck> {
    this.connect();
    if (!stream.subjects.includes(message.subject)) throw new Error("no stream");
    if (this.messages.some((m) => m.headers["Nats-Msg-Id"] === message.headers["Nats-Msg-Id"]))
      return "duplicate";
    if (this.messages.length >= this.capacity) return "full";
    this.messages.push(structuredClone(message));
    return "stored";
  }
  async pull(_stream: NoticeStream, subject: string, durable: string) {
    this.connect();
    const acked = this.acknowledged.get(durable) ?? new Set<BrokerNotice>();
    this.acknowledged.set(durable, acked);
    const next = this.messages.find((m) => m.subject === subject && !acked.has(m));
    if (next)
      return {
        ...next,
        ack: async () => {
          if (this.loseAck) {
            this.loseAck = false;
            throw new Error("lost ACK");
          }
          acked.add(next);
        },
      };
  }
}
