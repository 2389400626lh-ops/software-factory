import { type ClientRequest, IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import { Socket } from "node:net";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { deliverTeamsCard, renderTeamsCard } from "../../src/teams/index.ts";

const nonce = "a".repeat(43);
const evidenceUrl = "https://factory.example/evidence/opaque_ref";
const approval = {
  evidenceUrl,
  risk: "low" as const,
  stale: false,
  webRequired: false,
  nonce,
};
const destination = {
  serviceUrl: "https://smba.trafficmanager.net/amer/",
  conversationId: "19:team@example",
  replyToId: "activity-1",
};

describe("Teams Adaptive Card delivery", () => {
  it("renders only opaque data from a restricted approval", () => {
    const restricted = { ...approval, title: "Restricted title", content: "Restricted content" };
    const card = renderTeamsCard(restricted);
    expect(card.actions).toEqual([
      { type: "Action.OpenUrl", title: "Review on web", url: evidenceUrl },
      {
        type: "Action.Execute",
        title: "Approve",
        verb: "approve",
        associatedInputs: "none",
        data: { nonce },
      },
    ]);
    expect(JSON.stringify(card)).not.toContain("Restricted");
  });

  it("offers a web-only handoff for high-risk, stale, web-required or missing actions", () => {
    for (const change of [{ risk: "high" as const }, { stale: true }, { webRequired: true }]) {
      const card = renderTeamsCard({ ...approval, ...change });
      expect(card.actions.map(({ type }) => type)).toEqual(["Action.OpenUrl"]);
      expect(JSON.stringify(card)).not.toContain(nonce);
    }
    expect(renderTeamsCard({ ...approval, nonce: "invalid" }).actions).toHaveLength(1);
    expect(() =>
      renderTeamsCard({ ...approval, evidenceUrl: "http://factory.example/ref" }),
    ).toThrow();
  });

  it("posts the card as a Teams connector reply", async () => {
    let body = "";
    const request = vi.fn((_options: RequestOptions, respond: (r: IncomingMessage) => void) => {
      const outgoing = new PassThrough();
      outgoing.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      outgoing.once("end", () => {
        const response = new IncomingMessage(new Socket());
        response.statusCode = 204;
        response.push(null);
        respond(response);
      });
      return outgoing as unknown as ClientRequest;
    });
    const result = await deliverTeamsCard(destination, approval, {
      getToken: async () => "test-token-connector",
      outbound: { lookup: async () => [{ address: "8.8.8.8" }], request },
    });
    expect(result).toEqual({ ok: true });
    expect(request.mock.calls[0]?.[0]).toMatchObject({
      path: "/amer/v3/conversations/19%3Ateam%40example/activities/activity-1",
      hostname: "8.8.8.8",
      servername: "smba.trafficmanager.net",
      method: "POST",
      headers: { authorization: "Bearer test-token-connector" },
    });
    expect(JSON.parse(body)).toMatchObject({
      type: "message",
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: renderTeamsCard(approval),
        },
      ],
    });
  });

  it("refuses substituted endpoints and rejects private DNS answers before dialing", async () => {
    const getToken = vi.fn(async () => "test-token-connector");
    const request = vi.fn(() => {
      throw new Error("unexpected outbound dial");
    });
    const lookup = vi.fn(async () => [{ address: "127.0.0.1" }]);
    const outbound = { lookup, request };
    for (const serviceUrl of [
      "https://smba.trafficmanager.net.example/amer/",
      "https://unrelated.trafficmanager.net/amer/",
      "http://smba.trafficmanager.net/amer/",
      "https://smba.trafficmanager.net:444/amer/",
      "https://smba.trafficmanager.net/amer/?target=other",
    ]) {
      expect(
        await deliverTeamsCard({ ...destination, serviceUrl }, approval, { getToken, outbound }),
      ).toMatchObject({ ok: false, retryable: false });
    }
    expect(getToken).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(await deliverTeamsCard(destination, approval, { getToken, outbound })).toMatchObject({
      ok: false,
    });
    expect(lookup).toHaveBeenCalledWith("smba.trafficmanager.net");
    expect(request).not.toHaveBeenCalled();
  });
});
