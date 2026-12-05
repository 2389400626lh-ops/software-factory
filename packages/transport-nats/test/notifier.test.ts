import type { CellPlacement, PlacementChecker } from "@agentrail/residency/contract";
import { describe, expect, it, vi } from "vitest";
import {
  createNoticeNotifier,
  type NoticeConsumer,
  type NoticeScope,
  noticeSubject,
  validateNoticeStream,
} from "../src/index.ts";
import { Loopback } from "./loopback.ts";

const home: NoticeScope = {
  tenantId: "tenant",
  teamId: "team",
  cellId: "cell",
  region: "west",
  generation: 1,
};
const wake = { id: "row1", kind: "dispatch_wakeup" } as const;
function config(scope: NoticeScope) {
  return {
    discard: "new",
    subjects: [noticeSubject(scope, "event_committed"), noticeSubject(scope, "dispatch_wakeup")],
  };
}
function fixture(scope = home, client = new Loopback(), binding = scope) {
  let current: CellPlacement | undefined = {
    ...scope,
    status: "active",
    allowedRegions: [scope.region],
    updatedAt: "now",
  };
  const placement: PlacementChecker = {
    resolve: async () => current,
    async verify(input) {
      if (!current)
        return { ok: false, code: "missing_placement", reason: "missing", sink: input.sink };
      if (input.expectedGeneration !== current.generation)
        return { ok: false, code: "stale_generation", reason: "stale", sink: input.sink };
      return { ok: true, placement: current, fence: current };
    },
  };
  const open = () =>
    createNoticeNotifier({
      scope,
      stream: config(scope),
      placement,
      client: client.connectAccount(binding, config(scope)),
    });
  const receipts = new Set<string>();
  const advance = vi.fn();
  const consumer: NoticeConsumer = {
    hasReceipt: async (_scope, key) => receipts.has(key),
    async reconcile(_scope, n, key) {
      advance(n.kind);
      receipts.add(key);
    },
    quarantine: vi.fn(async () => {}),
  };
  const consume = () => open().consumeOne("dispatch_wakeup", "worker", consumer);
  return {
    client,
    consumer,
    advance,
    consume,
    open,
    publish: () => open().deliver({ request: wake }),
    place: (p?: Partial<CellPlacement>) => {
      current = p && current ? { ...current, ...p } : undefined;
    },
  };
}
describe("scoped outbox notices", () => {
  for (const mismatch of [{ tenantId: "foreign" }, { cellId: "foreign" }, { region: "foreign" }]) {
    it("rejects a mismatched broker binding " + JSON.stringify(mismatch), async () => {
      const f = fixture(home, new Loopback(), { ...home, ...mismatch });
      await expect(f.publish()).rejects.toThrow("Foreign notice broker");
      await expect(f.consume()).rejects.toThrow("Foreign notice broker");
      expect(f.client.calls).toBe(0);
    });
  }
  it("deduplicates stable headers and keeps an exhausted outbox row retryable", async () => {
    const f = fixture();
    f.client.capacity = 1;
    expect(await f.publish()).toBe("stored");
    expect(await f.publish()).toBe("duplicate");
    expect(f.client.messages[0]?.headers["Nats-Msg-Id"]).toBe(
      "sf.cell.tenant.team.notices.dispatch_wakeup.row1",
    );
    const row = { request: { ...wake, id: "row2" } };
    await expect(f.open().deliver(row)).rejects.toThrow("full");
    expect(f.client.messages.map((m) => m.body)).toEqual([wake]);
    f.client.capacity = 2;
    expect(await f.open().deliver(row)).toBe("stored");
  });
  it("ACKs after reconciliation, recovers lost ACK and duplicate deliveries on restart", async () => {
    const f = fixture();
    await f.publish();
    f.client.loseAck = true;
    await expect(f.consume()).rejects.toThrow("lost ACK");
    f.client.messages.push(structuredClone(f.client.messages[0]!));
    expect(await f.consume()).toBe("processed");
    expect(await f.consume()).toBe("processed");
    expect(await f.consume()).toBe("idle");
    expect(f.advance).toHaveBeenCalledTimes(1);
  });
  it("leaves failed reconciliation unacknowledged", async () => {
    const f = fixture();
    await f.publish();
    await expect(
      f.open().consumeOne("dispatch_wakeup", "worker", {
        ...f.consumer,
        reconcile: async () => {
          throw new Error("cursor unavailable");
        },
      }),
    ).rejects.toThrow("cursor unavailable");
    expect(await f.consume()).toBe("processed");
    expect(f.advance).toHaveBeenCalledTimes(1);
  });
  it("isolates tenants sharing team, durable, and outbox identifiers", async () => {
    const a = fixture(),
      b = fixture({ ...home, tenantId: "another" }, a.client);
    await a.publish();
    expect(await b.consume()).toBe("idle");
    await b.publish();
    expect(await b.consume()).toBe("processed");
    expect(await a.consume()).toBe("processed");
    expect(() => validateNoticeStream(home, config({ ...home, tenantId: "another" }))).toThrow();
    for (const teamId of ["*", ">", "injected.token", "bad\n"])
      expect(() => config({ ...home, teamId })).toThrow();
  });
  for (const overrides of [
    { republish: { dest: "foreign" } },
    { subject_transform: { dest: "foreign" } },
    { no_ack: true },
    { mirror_direct: true },
    { discard: "old" },
    { sources: [{ name: "other-cell" }] },
    { mirror: { name: "foreign" } },
    { sources: null },
    { subjects: ["sf.>"] },
  ]) {
    it("refuses unsafe stream " + JSON.stringify(overrides), () => {
      expect(() => validateNoticeStream(home, { ...config(home), ...overrides })).toThrow();
    });
  }
  it("accepts local server defaults on stream readback", async () => {
    const f = fixture();
    f.client.streamOverrides = {
      name: "team-notices",
      storage: "file",
      compression: "none",
      sealed: false,
      deny_delete: false,
      deny_purge: false,
      allow_rollup_hdrs: false,
      allow_direct: false,
      mirror_direct: false,
      consumer_limits: {},
      sources: [],
    };
    expect(await f.publish()).toBe("stored");
    expect(await f.consume()).toBe("processed");
  });
  for (const field of ["republish", "subject_transform", "unknown_field"]) {
    it("rejects broker readback containing " + field + " before publish or pull", async () => {
      const f = fixture();
      f.client.streamOverrides = { [field]: { dest: "foreign" } };
      await expect(f.publish()).rejects.toThrow(field);
      await expect(f.consume()).rejects.toThrow(field);
      expect(f.client.calls).toBe(0);
    });
  }
  for (const p of [
    undefined,
    { generation: 2 },
    { cellId: "foreign" },
    { region: "east" },
    { tenantId: "other" },
    { teamId: "other" },
    { status: "suspended" },
  ] as const) {
    it("denies publish and pull before broker access for " + JSON.stringify(p), async () => {
      const f = fixture();
      f.place(p);
      await expect(f.publish()).rejects.toThrow();
      await expect(f.consume()).rejects.toThrow();
      expect(f.client.calls).toBe(0);
    });
  }
  for (const body of ["approval", "decision", "withdrawal", "claim", "report"].map((kind) => ({
    ...wake,
    kind,
  }))) {
    it("rejects " + body.kind + " on publish and pull", async () => {
      const f = fixture();
      await expect(f.open().deliver({ request: body })).rejects.toThrow();
      await expect(f.open().deliver({ request: { ...wake, command: body } })).rejects.toThrow();
      expect(f.client.calls).toBe(0);
      const subject = noticeSubject(home, wake.kind);
      f.client.messages.push({
        subject,
        body,
        headers: { "Nats-Msg-Id": subject + "." + wake.id },
      });
      expect(await f.consume()).toBe("rejected");
      expect(f.consumer.quarantine).toHaveBeenCalledTimes(1);
      expect(f.advance).toHaveBeenCalledTimes(0);
    });
  }
  it("detects a forged header and an event committed on the wrong subject", async () => {
    const f = fixture(),
      subject = noticeSubject(home, wake.kind);
    for (const [id, kind] of [
      ["wrong", wake.kind],
      [subject + ".row1", "event_committed"],
    ]) {
      f.client.messages.push({ subject, body: { ...wake, kind }, headers: { "Nats-Msg-Id": id! } });
      expect(await f.consume()).toBe("rejected");
    }
    expect(f.advance).toHaveBeenCalledTimes(0);
  });
  it("reconciles a committed event against the verified log", async () => {
    const f = fixture();
    await f.open().deliver({ request: { ...wake, kind: "event_committed" } });
    expect(await f.consume()).toBe("idle");
    expect(await f.open().consumeOne("event_committed", "log", f.consumer)).toBe("processed");
    expect(f.advance).toHaveBeenCalledWith("event_committed");
  });
});
