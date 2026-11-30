import { createHash, createHmac } from "node:crypto";
import { createBitbucketClient } from "@agentrail/forges";
import {
  bitbucketBinding,
  bitbucketPr,
  bitbucketUser,
  fakeForge,
  head,
  reply,
  repoId,
  revision,
  workspaceId,
} from "@agentrail/forges/testing";
import { expect, it } from "vitest";
import { createBitbucketForge, type InboundDelivery } from "../src/index.ts";

const secret = "test-token-bitbucket-webhook";
const secrets = { sourceId: bitbucketBinding.sourceId, secrets: [secret] };
const deliveryId = "dddddddd-dddd-dddd-dddd-dddddddddddd";
const event = { repository: { uuid: repoId }, pullrequest: bitbucketPr() };
function inbound(value: unknown = event, key = "pullrequest:created"): InboundDelivery {
  const body = new TextEncoder().encode(JSON.stringify(value));
  return {
    transport: "webhook",
    sourceId: secrets.sourceId,
    receivedAt: 0,
    body,
    headers: {
      "x-event-key": key,
      "x-request-uuid": `{${deliveryId}}`,
      "x-hub-signature": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    },
  };
}
it("verifies the exact Bitbucket body, binds the repository and shares revision IDs with polling", async () => {
  const fake = await fakeForge((req, res) => {
    if (req.url?.includes("pullrequests?")) return reply(res, { values: [bitbucketPr()] });
    return reply(res, { values: [] });
  });
  try {
    const forge = createBitbucketForge(
      createBitbucketClient({ ...fake, workspaceId, binding: bitbucketBinding }),
    );
    const delivery = inbound();
    const proof = forge.webhook.verify(delivery, secrets);
    expect(proof).toMatchObject({
      ok: true,
      delivery: { auth: "signature" },
    });
    expect(
      forge.webhook.verify({ ...delivery, body: new TextEncoder().encode("{}") }, secrets),
    ).toMatchObject({ code: "bad_signature" });
    expect(forge.webhook.verify({ ...delivery, headers: {} }, secrets)).toMatchObject({
      code: "missing_signature",
    });
    if (!proof.ok) throw Error("Expected authenticated delivery");
    expect(proof.delivery.eventKey).toContain(
      createHash("sha256").update(delivery.body).digest("hex"),
    );
    const replay = forge.webhook.verify(
      {
        ...delivery,
        headers: {
          ...delivery.headers,
          "x-request-uuid": "{eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee}",
        },
      },
      secrets,
    );
    expect(replay).toMatchObject({ ok: true, delivery: { eventKey: proof.delivery.eventKey } });
    const changedEvent = forge.webhook.verify(inbound(event, "pullrequest:updated"), secrets);
    if (!changedEvent.ok) throw Error("Expected authenticated delivery");
    expect(changedEvent.delivery.eventKey).not.toBe(proof.delivery.eventKey);
    const result = await forge.webhook.parse(proof.delivery);
    if (!result.ok) throw Error("Expected parsed delivery");
    const polled = await forge.poll();
    expect(polled.observations[0]?.deliveryId).toBe(result.observations[0]?.deliveryId);
    expect(await forge.webhook.parse({ ...proof.delivery, eventKey: "forged-header" })).toEqual(
      result,
    );
    const spoof = forge.webhook.verify(
      inbound({ ...event, repository: { uuid: "wrong" } }),
      secrets,
    );
    if (!spoof.ok) throw Error("Expected signed delivery");
    expect(await forge.webhook.parse(spoof.delivery)).toMatchObject({ code: "malformed" });
  } finally {
    await fake.close();
  }
});

it("maps signed comment commands and reads back approval or change-request state", async () => {
  const fake = await fakeForge((req, res) => {
    if (req.url?.endsWith(`/commit/${head.slice(0, 12)}`)) return reply(res, { hash: head });
    if (req.url?.endsWith("/pullrequests/2"))
      return reply(
        res,
        bitbucketPr({
          participants: [{ user: bitbucketUser, approved: true, participated_on: revision }],
        }),
      );
    return reply(res, { values: [] });
  });
  try {
    const { webhook } = createBitbucketForge(
      createBitbucketClient({ ...fake, workspaceId, binding: bitbucketBinding }),
    );
    const checked = webhook.verify(
      inbound(
        {
          ...event,
          pullrequest: bitbucketPr({
            source: { ...event.pullrequest.source, commit: { hash: head.slice(0, 12) } },
          }),
          actor: bitbucketUser,
        },
        "pullrequest:approved",
      ),
      secrets,
    );
    if (!checked.ok) throw Error("Expected authenticated delivery");
    expect(await webhook.parse(checked.delivery)).toMatchObject({
      ok: true,
      observations: [
        {
          type: "bitbucket.approved",
          forgeIdentity: { accountUuid: bitbucketUser.uuid },
        },
      ],
    });
    expect(
      await webhook.parse({
        ...checked.delivery,
        headers: { "x-event-key": "pullrequest:changes_request_created" },
      }),
    ).toEqual({ ok: true, observations: [] });
    const note = webhook.verify(
      inbound(
        {
          ...event,
          comment: {
            id: 1,
            user: bitbucketUser,
            created_on: revision,
            content: { raw: "/factory run fix tests" },
          },
        },
        "pullrequest:comment_created",
      ),
      secrets,
    );
    if (!note.ok) throw Error("Expected authenticated comment");
    expect(await webhook.parse(note.delivery)).toMatchObject({
      ok: true,
      observations: [
        {
          type: "bitbucket.pull_request_comment",
          body: "fix tests",
          fields: { command: "run" },
        },
      ],
    });
  } finally {
    await fake.close();
  }
});
