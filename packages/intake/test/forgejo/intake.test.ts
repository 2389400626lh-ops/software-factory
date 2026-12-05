import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createForgejoIntake } from "../../src/forgejo/intake.ts";

const binding = {
  origin: "https://forge.example.test",
  repo: "acme/widget",
  repoId: "17",
  tenantId: "t",
  teamId: "team",
  projectId: "p",
  sourceId: "s",
};
const change = {
  repoId: "17",
  number: 3,
  head: "a".repeat(40),
  base: "b".repeat(40),
  headRef: "factory/topic",
  baseRef: "main",
  sourceRepoId: "17",
  state: "open" as const,
  title: "Canonical title",
  body: "Canonical body",
  url: "https://forge.example.test/acme/widget/pulls/3",
  draft: false,
  autoMerge: false,
  approvals: [],
  checks: "unknown" as const,
  author: { kind: "forgejo" as const, userId: "6", login: "author", origin: binding.origin },
};
const body = new TextEncoder().encode('{"number":3,"title":"Untrusted"}');
const digest = `sha256:${createHash("sha256").update(body).digest("hex")}`;
const inbound = { sourceId: "s", transport: "webhook" as const, receivedAt: 1, headers: {}, body };

function fixture() {
  const read = vi.fn(async () => ({ ok: true as const, change }));
  const verify = vi.fn(() => ({ ok: true as const, digest }));
  const poll = vi.fn(async () => ({ observations: [change], next: 2 }));
  return {
    intake: createForgejoIntake({ binding, webhook: { read, verify }, poll }),
    read,
    verify,
    poll,
  };
}

it("reads canonical PR data and uses the signed digest for a stable Factory observation", async () => {
  const { intake, read } = fixture();
  const verified = intake.verify(inbound, { sourceId: "s", secrets: ["test-token-hook"] });
  if (!verified.ok) throw Error("Expected verification");
  const first = await intake.parse(verified.delivery);
  expect(first).toMatchObject({
    ok: true,
    observations: [
      {
        source: { provider: "forgejo", id: "s", auth: "signature" },
        type: "forgejo",
        deliveryId: `s:${digest}`,
        title: change.title,
        body: change.body,
        forgeIdentity: change.author,
        fields: { number: 3, repoId: "17", head: change.head },
      },
    ],
  });
  expect(await intake.parse(verified.delivery)).toEqual(first);
  expect(read).toHaveBeenCalledWith(body, undefined);
});

it("refuses cross-source verification and modified bytes without canonical reads", async () => {
  const { intake, read, verify } = fixture();
  expect(
    intake.verify({ ...inbound, sourceId: "other" }, { sourceId: "other", secrets: [] }),
  ).toMatchObject({ ok: false });
  expect(verify).not.toHaveBeenCalled();
  const result = intake.verify(inbound, { sourceId: "s", secrets: [] });
  if (!result.ok) throw Error("Expected verification");
  result.delivery.body[0] = 0;
  await expect(intake.parse(result.delivery)).resolves.toMatchObject({ ok: false });
  expect(body[0]).toBe(123);
  expect(read).not.toHaveBeenCalled();
});

it("maps polled changes and carries the underlying cursor", async () => {
  const { intake, poll } = fixture();
  await expect(intake.poll(1)).resolves.toMatchObject({
    next: 2,
    observations: [
      { source: { provider: "forgejo", auth: "poll" }, fields: { head: change.head } },
    ],
  });
  expect(poll).toHaveBeenCalledWith(1, undefined);
});
