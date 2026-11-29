import { createGitLabClient } from "@agentrail/forges";
import {
  fakeForge,
  gitlabBinding,
  gitlabMr,
  gitlabUser,
  reply,
  revision,
} from "@agentrail/forges/testing";
import { expect, it } from "vitest";
import { createGitLabForge, type InboundDelivery } from "../src/index.ts";

const secret = "test-token-webhook";
const secrets = { sourceId: gitlabBinding.sourceId, secrets: ["test-token-prior", secret] };
const event = {
  object_kind: "merge_request",
  project: { id: 42 },
  object_attributes: { iid: 2, title: "Tampered" },
};
function inbound(
  body: unknown = event,
  headers: Record<string, string> = { "x-gitlab-token": secret },
): InboundDelivery {
  return {
    transport: "webhook",
    sourceId: secrets.sourceId,
    receivedAt: 0,
    body: new TextEncoder().encode(JSON.stringify(body)),
    headers,
  };
}

it("authenticates only direct source-bound deliveries, strips the token and confirms state via REST", async () => {
  const fake = await fakeForge((req, res) => {
    if (req.url?.endsWith("/merge_requests/2")) return reply(res, gitlabMr());
    if (req.url?.endsWith("/merge_requests/2/notes/3"))
      return reply(res, {
        id: 3,
        body: "/factory run verified",
        author: gitlabUser,
        created_at: revision,
      });
    return reply(res, {}, 404);
  });
  try {
    const { webhook } = createGitLabForge(createGitLabClient({ ...fake, binding: gitlabBinding }));
    const uuid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const delivery = inbound(event, { "x-gitlab-token": secret, "x-gitlab-event-uuid": uuid });
    expect(webhook.verify(inbound(event, {}), secrets)).toMatchObject({
      code: "missing_signature",
    });
    expect(
      webhook.verify(inbound(event, { "x-gitlab-token": "test-token-altered" }), secrets),
    ).toMatchObject({ code: "bad_signature" });
    expect(webhook.verify({ ...delivery, transport: "relay" }, secrets)).toMatchObject({
      code: "unsupported",
    });
    expect(webhook.verify(delivery, { ...secrets, sourceId: "other" })).toMatchObject({
      code: "unsupported",
    });
    const proof = webhook.verify(delivery, secrets);
    expect(proof).toMatchObject({
      ok: true,
      delivery: { auth: "token", eventKey: uuid, headers: { "x-gitlab-event-uuid": uuid } },
    });
    if (!proof.ok) throw Error("Expected authenticated delivery");
    expect(proof.delivery.headers["x-gitlab-token"]).toBeUndefined();
    expect(await webhook.parse(proof.delivery)).toMatchObject({
      ok: true,
      observations: [
        {
          title: "Change",
          forgeIdentity: { userId: "42", origin: gitlabBinding.origin },
        },
      ],
    });
    expect(await webhook.parse(proof.delivery)).toEqual(await webhook.parse(proof.delivery));
    const note = webhook.verify(
      inbound({
        object_kind: "note",
        project: { id: 42 },
        merge_request: { iid: 2 },
        object_attributes: { id: 3, noteable_type: "MergeRequest", note: "/factory cancel" },
      }),
      secrets,
    );
    expect(note).toMatchObject({
      ok: true,
      delivery: { eventKey: expect.stringMatching(/^sha256:/) },
    });
    if (!note.ok) throw Error("Expected authenticated note");
    expect(await webhook.parse(note.delivery)).toMatchObject({
      ok: true,
      observations: [
        {
          type: "gitlab.merge_request_comment",
          body: "verified",
          fields: { command: "run", commentId: 3 },
        },
      ],
    });
    const spoof = webhook.verify(inbound({ ...event, project: { id: 43 } }), secrets);
    if (!spoof.ok) throw Error("Expected authenticated delivery");
    expect(await webhook.parse(spoof.delivery)).toMatchObject({ ok: false, code: "malformed" });
  } finally {
    await fake.close();
  }
});

it("uses GitLab ETags and the same admission key for poll and webhook for a revision", async () => {
  const seen: (string | undefined)[] = [];
  const issue = {
    project_id: 42,
    iid: 1,
    title: "Issue",
    updated_at: revision,
    author: gitlabUser,
  };
  const fake = await fakeForge((req, res) => {
    if (req.url?.endsWith("/merge_requests/2")) return reply(res, gitlabMr());
    if (req.url?.includes("/issues?")) return reply(res, [issue]);
    const etag = '"changes"';
    seen.push(req.headers["if-none-match"]);
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304).end();
      return;
    }
    res.setHeader("etag", etag);
    return reply(res, [gitlabMr()]);
  });
  try {
    const forge = createGitLabForge(createGitLabClient({ ...fake, binding: gitlabBinding }));
    const proof = forge.webhook.verify(inbound(), secrets);
    if (!proof.ok) throw Error("Expected authenticated delivery");
    const pushed = await forge.webhook.parse(proof.delivery);
    if (!pushed.ok) throw Error("Expected readback");
    const changes = await forge.poll();
    expect(changes.observations[0]?.deliveryId).toBe(pushed.observations[0]?.deliveryId);
    const issues = await forge.poll(changes.next);
    expect(issues.observations[0]?.type).toBe("gitlab.issue");
    expect((await forge.poll(issues.next)).observations).toEqual([]);
    expect(seen).toEqual([undefined, '"changes"']);
  } finally {
    await fake.close();
  }
});
