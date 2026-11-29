// Synthetic Socket Mode and Slack Web API requests following ADR-0016.
import { expect, it } from "vitest";
import { canary, matches } from "../../redteam/test/exit-credentials-canary.ts";
import { decidedCard, slackWebApi } from "../src/index.ts";
import { APP_TOKEN, BOT_TOKEN, fakeWebApi } from "./fake-slack.ts";

it("keeps Slack API bearers and the socket URL out of the posted card and its receipt", async () => {
  const socket = `wss://socket.invalid/?ticket=${encodeURIComponent(canary("socket"))}`;
  const secrets = new Map([
    ["app token", APP_TOKEN],
    ["bot token", BOT_TOKEN],
    ["socket URL", socket],
  ]);
  const fake = await fakeWebApi(() => socket);
  try {
    const api = slackWebApi({ appToken: APP_TOKEN, botToken: BOT_TOKEN, baseUrl: fake.baseUrl });
    const opened = await api.openConnection();
    expect(opened.ok && opened.value === socket).toBe(true);
    const card = decidedCard(
      "Add a regression test",
      { voted: { slackUser: "U_TEST" }, status: "satisfied" },
      "https://factory.invalid/runs/r_exit52",
    );
    const receipt = await api.postMessage({ channel: "C_TEST", ...card });
    expect(receipt.ok).toBe(true);
    const [open, post] = fake.calls;
    expect(open?.authorization === `Bearer ${APP_TOKEN}`).toBe(true);
    expect(post?.authorization === `Bearer ${BOT_TOKEN}`).toBe(true);
    expect(JSON.stringify(post?.body)).toContain("Add a regression test");
    expect(matches(JSON.stringify([post?.body, receipt]), secrets)).toEqual([]);
  } finally {
    await fake.close();
  }
});
