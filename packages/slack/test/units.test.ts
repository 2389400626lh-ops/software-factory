import type { ApprovalInboxItem } from "@agentrail/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  approvalCard,
  cardMode,
  decodeCardValue,
  encodeCardValue,
  LINK_CODE_TTL_MS,
  memoryLinkCodes,
  normalizeLinkCode,
  runUrl,
  slackIdentity,
  slackWebApi,
} from "../src/index.ts";
import { APP_TOKEN, BOT_TOKEN, fakeWebApi } from "./fake-slack.ts";

const HASH = `sha256:${"c".repeat(64)}`;

function item(
  overrides: Partial<ApprovalInboxItem> & { friction?: object } = {},
): ApprovalInboxItem {
  const { friction, ...rest } = overrides;
  return {
    id: "inbox-1",
    kind: "approval",
    title: "Ship <https://evil.example|the fix> & more",
    run: { id: "run_7", status: "awaiting_approval" },
    workItem: { id: "wi_7", title: "x" },
    workflow: { name: "dev.fix", version: 1 },
    riskTier: "low",
    owner: { kind: "user", id: "dev.rao" },
    mine: false,
    why: "Needs <!here> one approval",
    since: "2026-11-27T08:30:00Z",
    stages: [],
    actions: [],
    approval: {
      approvalId: "apr_7",
      policy: "default",
      approving: [
        {
          name: "change",
          type: "git_change",
          hash: HASH,
          url: "https://github.com/acme/checkout/pull/913",
          label: "PR #913",
        },
      ],
      quorum: { required: 1, received: 0 },
      friction: { viewArtifact: false, reason: false, channels: [], ...friction },
    },
    ...rest,
  } as ApprovalInboxItem;
}

describe("card mode", () => {
  it("offers buttons only for low tier without friction Slack can't carry", () => {
    expect(cardMode(item())).toEqual({ kind: "buttons" });
    expect(cardMode(item({ riskTier: "high" }))).toMatchObject({
      kind: "link",
      why: expect.stringContaining("high-tier"),
    });
    expect(cardMode(item({ riskTier: "medium" })).kind).toBe("link");
    const { riskTier: _, ...untiered } = item();
    expect(cardMode(untiered as ApprovalInboxItem).kind).toBe("link");
    expect(cardMode(item({ friction: { reason: true } })).kind).toBe("link");
    expect(cardMode(item({ friction: { viewArtifact: true } })).kind).toBe("link");
    expect(cardMode(item({ friction: { channels: ["web", "github_review"] } })).kind).toBe("link");
    expect(cardMode(item({ friction: { channels: ["web", "slack"] } })).kind).toBe("buttons");
  });

  it("renders escaped mrkdwn and a link to the run", () => {
    const card = approvalCard(item(), { webBaseUrl: "https://factory.tail-test.ts.net" });
    const json = JSON.stringify(card.blocks);
    expect(json).not.toContain("<!here>");
    expect(json).toContain("&lt;!here&gt;");
    expect(json).toContain("<https://github.com/acme/checkout/pull/913|PR #913>");
    expect(json).toContain("https://factory.tail-test.ts.net/runs/run_7");
    expect(card.text).not.toContain("<https://evil.example");
  });

  it("round-trips a card value and refuses anything malformed", () => {
    const value = {
      v: 1 as const,
      run: "run_7",
      approval: "apr_7",
      bindsTo: [{ name: "change", hash: HASH }],
    };
    expect(decodeCardValue(encodeCardValue(value))).toEqual(value);
    for (const bad of [
      undefined,
      "not json",
      JSON.stringify({ ...value, v: 2 }),
      JSON.stringify({ ...value, bindsTo: [] }),
      JSON.stringify({ ...value, bindsTo: [{ name: "change", hash: "sha256:nope" }] }),
      JSON.stringify({ ...value, run: "../../admin" }),
      JSON.stringify({ ...value, run: "x".repeat(3000) }),
    ])
      expect(decodeCardValue(bad)).toBeUndefined();
  });

  it("builds run URLs under the base path, encoding the id", () => {
    expect(runUrl("https://f.example/ui", "run 1")).toBe("https://f.example/ui/runs/run%201");
  });
});

describe("link codes", () => {
  const priya = { kind: "slack" as const, team: "T0ACME42", user: "U0PRIYA7" };
  const now = Date.parse("2026-11-27T09:00:00Z");

  it("redeems once, within ten minutes, for the identity it was issued to", () => {
    const codes = memoryLinkCodes();
    const { code, expiresAt } = codes.issue(priya, now);
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
    expect(expiresAt).toBe(now + LINK_CODE_TTL_MS);
    expect(codes.redeem(code.toLowerCase().replace("-", " "), now + 1000)).toEqual(priya);
    expect(codes.redeem(code, now + 2000)).toBeUndefined();
    const late = codes.issue(priya, now).code;
    expect(codes.redeem(late, now + LINK_CODE_TTL_MS)).toBeUndefined();
  });

  it("revokes an identity's earlier code when it issues a new one", () => {
    const codes = memoryLinkCodes();
    const first = codes.issue(priya, now).code;
    const second = codes.issue(priya, now + 10).code;
    expect(codes.redeem(first, now + 20)).toBeUndefined();
    expect(codes.redeem(second, now + 20)).toEqual(priya);
  });

  it("normalizes the letters people confuse, and refuses wrong lengths", () => {
    expect(normalizeLinkCode("ab-c1 o0 il")).toBe("ABC10011");
    expect(memoryLinkCodes().redeem("short", now)).toBeUndefined();
  });

  it("bounds the codes outstanding", () => {
    const codes = memoryLinkCodes({ maxOutstanding: 2 });
    codes.issue(priya, now);
    codes.issue({ ...priya, user: "U0DEV42" }, now);
    expect(() => codes.issue({ ...priya, user: "U0SAM99" }, now)).toThrow("Too many");
    expect(() => codes.issue({ ...priya, user: "U0SAM99" }, now + LINK_CODE_TTL_MS)).not.toThrow();
  });
});

describe("Slack identities", () => {
  it("accepts workspace and Grid ids and nothing else", () => {
    expect(slackIdentity("T0ACME42", "U0PRIYA7")).toEqual({
      kind: "slack",
      team: "T0ACME42",
      user: "U0PRIYA7",
    });
    expect(slackIdentity("E0GRID1", "W0GRID2")).toBeDefined();
    expect(slackIdentity("T0ACME42", "B0BOT1")).toBeUndefined();
    expect(slackIdentity("t0acme42", "U0PRIYA7")).toBeUndefined();
    expect(slackIdentity(undefined, "U0PRIYA7")).toBeUndefined();
  });
});

describe("Web API client", () => {
  const cleanup: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const task of cleanup.splice(0)) await task();
  });

  it("sends the right token to each method and keeps tokens out of errors", async () => {
    const web = await fakeWebApi(() => "ws://127.0.0.1:1/link");
    cleanup.push(web.close);
    const api = slackWebApi({ appToken: APP_TOKEN, botToken: BOT_TOKEN, baseUrl: web.baseUrl });
    expect(await api.openConnection()).toEqual({ ok: true, value: "ws://127.0.0.1:1/link" });
    expect(await api.postMessage({ channel: "C0FACTORY", text: "hi" })).toMatchObject({
      ok: true,
      value: { channel: "C0FACTORY" },
    });
    expect(web.calls.map((c) => [c.method, c.authorization])).toEqual([
      ["apps.connections.open", `Bearer ${APP_TOKEN}`],
      ["chat.postMessage", `Bearer ${BOT_TOKEN}`],
    ]);
    const wrong = slackWebApi({
      appToken: "test-token-wrong",
      botToken: "test-token-wrong",
      baseUrl: web.baseUrl,
    });
    const refused = await wrong.postEphemeral({ channel: "C0FACTORY", user: "U0SAM99", text: "x" });
    expect(refused).toEqual({ ok: false, error: "invalid_auth" });
    web.queue("chat.update", 429, { ok: false, error: "ratelimited" }, { "retry-after": "7" });
    expect(await api.update({ channel: "C0FACTORY", ts: "1.2", text: "x" })).toEqual({
      ok: false,
      error: "ratelimited",
      retryAfterMs: 7000,
    });
    web.queue("chat.update", 502, "<html>bad gateway</html>");
    expect(await api.update({ channel: "C0FACTORY", ts: "1.2", text: "x" })).toEqual({
      ok: false,
      error: "http_502",
    });
  });

  it("reports an unreachable API as a network error", async () => {
    const api = slackWebApi({
      appToken: APP_TOKEN,
      botToken: BOT_TOKEN,
      baseUrl: "http://127.0.0.1:9/api/",
      timeoutMs: 2000,
    });
    expect(await api.openConnection()).toEqual({ ok: false, error: "network" });
  });
});
