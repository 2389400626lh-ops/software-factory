import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { encodeCardValue, slackWebApi } from "../../slack/src/index.ts";
import { fakeSocketModeServer } from "../../slack/test/fake-slack.ts";
import { approveClick, DEV } from "../../slack/test/fixtures.ts";
import { crashPoints } from "./exit-recovery/effect-crash.ts";
import { forgeEffects } from "./exit-recovery/forge.ts";
import {
  type Channel,
  configureNotifications,
  notificationReceiver,
  paths,
  slackDm,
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

async function checkpointRows(r: Recovery) {
  const checkpoint = JSON.parse(
    await readFile(join(r.h.stateDir, "people-outbox.json"), "utf8"),
  ) as {
    pending: {
      attempt: number;
      key: string;
      slackPost?: "unsent" | { channel: string; oldest: number };
      voteRecorded?: true;
      job: { kind: string; channel?: string; delivery?: { body: string; id: string } };
    }[];
  };
  return checkpoint.pending;
}

async function pending(r: Recovery, channel: Channel) {
  return (await checkpointRows(r)).filter(({ job }) =>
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
  it("the fake Slack provider returns committed message metadata to a new client", async () => {
    const sink = await notificationReceiver();
    receiver = sink;
    const api = () =>
      slackWebApi({
        botToken: "test-token-slack-bot",
        appToken: "test-token-slack-app",
        baseUrl: `${sink.origin}/api/`,
      });
    const oldest = Date.now() - 5000;
    const post = await api().postMessage({ channel: slackDm, text: "hello", deliveryKey: "known" });
    expect(post.ok).toBe(true);
    const found = await api().findMessage(slackDm, "known", oldest);
    expect(found).toEqual(post);
  });

  for (const point of crashPoints) {
    const transportCut = point === "before call" || point === "before receipt";
    for (const channels of [["webhook", "web_push"], ["slack"]] as const) {
      const slack = channels[0] === "slack";
      const reconcile = slack && (point === "in flight" || point === "before receipt");
      it(
        `recovers ${channels.join(" and ")} after a coordinator crash ${point}`,
        async () => {
          const sink = await notificationReceiver();
          receiver = sink;
          const configuration = configureNotifications(sink);
          const trial = await recovery(forgeEffects(), {
            ...configuration,
            manualClock: reconcile,
          });
          r = trial;
          // Cut Slack before the post's send marker, while its row is reserved and
          // its target DM is still being resolved.
          const pathsToPark = channels.map((channel) =>
            channel === "slack" && point === "before call"
              ? "/api/conversations.open"
              : paths[channel],
          );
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
            if (channel === "slack" && point === "before call")
              expect(reserved[0]?.slackPost).toBe("unsent");
            if (channel === "slack" && reconcile) {
              const post = sink.commits("slack")[0];
              if (!post) throw Error("Missing committed Slack post");
              expect(reserved[0]).toMatchObject({
                key: JSON.parse(post.body.toString()).metadata.event_payload.delivery_key,
                slackPost: { channel: slackDm },
              });
            }
          }

          await trial.restart();
          if (reconcile) {
            await trial.advanceAmbiguity(119_000);
            // The run's terminal webhook is new on this incarnation. Delivering it proves
            // the outbox passed over the reserved Slack row at the stepped time.
            expect(sink.count("webhook_succeeded")).toBe(0);
            await trial.finish(run);
            await trial.h.until(
              async () => sink.count("webhook_succeeded"),
              (count) => count > 0,
              "the restarted outbox's terminal webhook at 119 seconds",
              30_000,
            );
            expect(sink.count("slack_lookup"), "Slack history requests at 119 seconds").toBe(0);
            // Reservation is persisted before sending. This also detects an early lookup
            // whose HTTP request hasn't reached the fake yet.
            expect((await pending(trial, "slack")).map(({ attempt }) => attempt)).toEqual([1]);
            await trial.advanceAmbiguity(120_000);
            await trial.h.until(
              async () => sink.count("slack_lookup"),
              (count) => count > 0,
              "Slack metadata lookup at 120 seconds on the coordinator's clock",
              30_000,
            );
          }
          await Promise.all(channels.map((channel) => settled(trial, sink, channel)));
          await trial.finish(run);
          await trial.assertGitHub(run);
          if (slack)
            expect(sink.count("slack_lookup"), "Slack history requests").toBe(reconcile ? 1 : 0);
          for (const channel of channels) {
            if (channel === "slack" || point === "after receipt" || point === "before call")
              expect(
                sink.count(channel),
                `${channel} writes: ${channel === "slack" ? sink.deliveryKeys().join(", ") : ""}`,
              ).toBe(1);
            else expect(sink.count(channel)).toBeGreaterThanOrEqual(1);
            if (channel === "webhook") sink.assertIdenticalWebhookRetries();
          }
        },
        reconcile ? 120_000 : 90_000,
      );
    }
  }

  it("resumes an acknowledged Slack vote's unsent card update", async () => {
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
    const messageTs = sink.messageTs();
    if (!messageTs) throw Error("Missing Slack card");
    const click = approveClick(
      DEV,
      encodeCardValue({
        v: 1,
        run: run.id,
        approval: approval.approvalId,
        bindsTo: approval.bindsTo,
      }),
      { channel: slackDm, messageTs },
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
    expect((await checkpointRows(trial)).filter(({ job }) => job.kind === "slack_vote")).toEqual([
      expect.objectContaining({ key: expect.stringMatching(/^slack\./), voteRecorded: true }),
    ]);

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
    await trial.h.until(
      async () =>
        sink.count("slack_update") === 1 &&
        (await checkpointRows(trial)).every(({ job }) => job.kind !== "slack_vote"),
      Boolean,
      "the checkpointed Slack card update",
      30_000,
    );
  }, 90_000);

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
