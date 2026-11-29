import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { encodeCardValue } from "../../slack/src/index.ts";
import { fakeSocketModeServer } from "../../slack/test/fake-slack.ts";
import { approveClick, DEV } from "../../slack/test/fixtures.ts";
import { crashPoints } from "./exit-recovery/effect-crash.ts";
import { finding } from "./exit-recovery/finding.ts";
import { forgeEffects } from "./exit-recovery/forge.ts";
import {
  type Channel,
  configureNotifications,
  notificationReceiver,
  paths,
} from "./exit-recovery/notifications.ts";
import { type Recovery, recovery } from "./exit-recovery/scenario.ts";

let r: Recovery | undefined;
let receiver: Awaited<ReturnType<typeof notificationReceiver>> | undefined;
let socketMode: Awaited<ReturnType<typeof fakeSocketModeServer>> | undefined;
afterEach(async () => {
  await r?.close();
  await receiver?.close();
  await socketMode?.close();
  r = undefined;
  receiver = undefined;
  socketMode = undefined;
});

async function pending(r: Recovery, channel: Channel) {
  const checkpoint = JSON.parse(
    await readFile(join(r.h.stateDir, "people-outbox.json"), "utf8"),
  ) as {
    pending: {
      attempt: number;
      job: { channel?: string; delivery?: { body: string; id: string } };
    }[];
  };
  return checkpoint.pending.filter(({ job }) =>
    channel === "webhook"
      ? job.delivery && JSON.parse(job.delivery.body).type === "run.created"
      : job.channel === channel,
  );
}

async function settled(
  r: Recovery,
  receiver: Awaited<ReturnType<typeof notificationReceiver>>,
  channel: Channel,
) {
  await r.h.until(
    async () => receiver.count(channel) > 0 && (await pending(r, channel)).length === 0,
    Boolean,
    `${channel} delivery checkpointed`,
    30_000,
  );
}

describe("notification recovery", () => {
  for (const point of crashPoints) {
    const transportCut = point === "before call" || point === "before receipt";
    for (const channels of [["webhook", "web_push"], ["slack"]] as const) {
      const duplicate =
        channels[0] === "slack" && (point === "in flight" || point === "before receipt");
      (duplicate ? finding : it)(
        `${duplicate ? "EXIT-R1: " : ""}recovers ${channels.join(" and ")} after a coordinator crash ${point}`,
        async () => {
          const sink = await notificationReceiver();
          receiver = sink;
          const configuration = configureNotifications(sink);
          const trial = await recovery(forgeEffects(), configuration);
          r = trial;
          const pathsToPark = channels.map((channel) => paths[channel]);
          const held = point === "in flight" ? channels.map((channel) => sink.hold(channel)) : [];
          await trial.initialize(
            transportCut
              ? {
                  provider: {
                    ...configuration.provider,
                    checkpoint: { paths: pathsToPark, point },
                  },
                }
              : {},
          );
          await configuration.register(trial);
          const run = await trial.startIssue();
          if (point === "after receipt")
            await Promise.all(channels.map((channel) => settled(trial, sink, channel)));
          else if (point === "in flight") await Promise.all(held.map((gate) => gate.committed));
          else await Promise.all(pathsToPark.map((path) => trial.waitForCheckpoint(path, point)));

          await trial.crash();
          for (const gate of held) gate.drop();
          for (const channel of channels) {
            const reserved = await pending(trial, channel);
            expect(reserved.map(({ attempt }) => attempt)).toEqual(
              point === "after receipt" ? [] : [1],
            );
            expect(sink.count(channel)).toBe(point === "before call" ? 0 : 1);
          }

          await trial.restart();
          await Promise.all(channels.map((channel) => settled(trial, sink, channel)));
          await trial.finish(run);
          await trial.assertGitHub(run);
          for (const channel of channels) {
            if (channel === "slack" || point === "after receipt" || point === "before call")
              expect(sink.count(channel)).toBe(1);
            else expect(sink.count(channel)).toBeGreaterThanOrEqual(1);
            if (channel === "webhook") sink.assertIdenticalWebhookRetries();
          }
        },
        90_000,
      );
    }
  }

  finding(
    "EXIT-R2: resumes an acknowledged Slack vote's unsent card update",
    async () => {
      const socket = await fakeSocketModeServer();
      socketMode = socket;
      const sink = await notificationReceiver(socket.url);
      receiver = sink;
      const configuration = configureNotifications(sink);
      const trial = await recovery(forgeEffects(), configuration);
      r = trial;
      await trial.initialize({
        provider: {
          ...configuration.provider,
          checkpoint: { paths: ["/api/chat.update"], point: "before call" },
        },
      });
      await configuration.register(trial);
      const run = await trial.startIssue();
      const approval = await trial.approval(run);
      await settled(trial, sink, "slack");
      const connection = await trial.h.until(
        async () => socket.live()[0],
        Boolean,
        "the Slack Socket Mode connection",
      );
      if (!connection) throw Error("Missing Slack connection");
      const click = approveClick(
        DEV,
        encodeCardValue({
          v: 1,
          run: run.id,
          approval: approval.approvalId,
          bindsTo: approval.bindsTo,
        }),
      );
      connection.send(click);
      await trial.waitForCheckpoint("/api/chat.update", "before call");
      await trial.h.until(
        async () => connection.received.some((row) => row.envelope_id === click.envelope_id),
        Boolean,
        "Slack to receive its acknowledgement",
        30_000,
      );
      await trial.crash();
      expect(sink.count("slack_update")).toBe(0);

      await trial.restart();
      const done = await trial.finish(run);
      expect(
        done.events.filter((e) => e.type === "approval.decided" && e.payload.channel === "slack"),
      ).toHaveLength(1);
      await trial.assertGitHub(run);
      await trial.h.until(
        async () => socket.live().some((client) => client.id !== connection.id),
        Boolean,
        "the restarted Slack Socket Mode connection",
        30_000,
      );
      expect(sink.count("slack_update")).toBe(1);
    },
    90_000,
  );

  for (const fault of ["killed", "cut off"] as const) {
    it(`delivers webhook, web push and Slack after a worker is ${fault}`, async () => {
      const sink = await notificationReceiver();
      receiver = sink;
      const configuration = configureNotifications(sink);
      const trial = await recovery(forgeEffects(), configuration);
      r = trial;
      await trial.initialize();
      await configuration.register(trial);
      const run = await trial.startIssue(fault);
      for (const channel of ["webhook", "web_push", "slack"] as const)
        await settled(trial, sink, channel);
      const done = await trial.finish(run);
      await trial.assertGitHub(run);
      trial.assertWorkerRecovery(run, done, fault);
      await trial.h.until(
        async () => sink.count("webhook_succeeded"),
        (count) => count >= 1,
        "a webhook for the replacement worker's finished run",
      );
      expect(sink.count("slack")).toBe(1);
    }, 90_000);
  }
});
