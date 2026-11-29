import type { Sha256 } from "@agentrail/contracts";
import { expect, it } from "vitest";
import {
  contextService,
  hydrateRestricted,
  idFor,
  prepareRestricted,
  restrictedEvent,
  sha256,
} from "../src/index.ts";
import { harness } from "./helpers.ts";

const input = {
  scope: { level: "paths" as const, repository: "demo/project", paths: ["private/path"] },
  title: "private title",
  body: "private body",
};
it("folds mixed history without private bytes, authorizes before hydration, and enforces CAS and immutable sensitivity", async () => {
  const h = harness({ authorizeRestricted: () => true });
  const bytes = new Map<Sha256, Uint8Array>();
  const blobs = {
    async get(hash: Sha256) {
      const content = bytes.get(hash);
      return content ? { content, mediaType: "application/json" } : null;
    },
    async put(b: Uint8Array) {
      const hash = sha256(new TextDecoder().decode(b));
      bytes.set(hash, b);
      return hash;
    },
  };
  const service = contextService({
    reader: h.reader,
    handle: h.core.handle,
    restricted: { blobs, stage: async (_by, _h, _b, publish) => publish() },
  });
  const { recordId } = await service.create(h.by(), {
    kind: "note",
    sensitivity: "restricted",
    content: input,
  });
  await service.create(h.by(), {
    kind: "note",
    content: { ...input, title: "public", body: "public", scope: { level: "team" } },
  });
  const allow = async () => true;
  const first = await service.get(recordId, allow);
  expect(first?.content).toEqual(input);
  expect(await service.get(recordId)).toBeUndefined();
  expect((await service.view()).count()).toBe(1);
  if (!first) throw new Error("missing revision");
  const changed = { ...input, body: "private revised" };
  expect((await service.revise(h.by(), recordId, first.digest, changed)).ok).toBe(true);
  expect(await service.revise(h.by(), recordId, first.digest, input)).toMatchObject({
    error: "stale_revision",
  });
  const last = await service.get(recordId, allow);
  if (!last) throw new Error("missing revision");
  expect(await service.retire(h.by(), recordId, last.digest, "private reason")).toMatchObject({
    error: "invalid_record",
  });
  expect((await service.retire(h.by(), recordId, last.digest)).ok).toBe(true);
  const history = await h.history();
  expect(history.filter(restrictedEvent).map((e) => e.type)).toEqual([
    "context.record_created",
    "context.record_revised",
    "context.record_retired",
  ]);
  expect(JSON.stringify(history)).not.toContain("private");
  expect(await h.core.replay()).toMatchObject({ matches: true });
  expect(await service.history(recordId, allow)).toHaveLength(3);
  expect(await service.history(recordId)).toEqual([]);
  expect(
    await service.create(h.by(), {
      kind: "note",
      content: { ...input, relations: [{ type: "depends_on", target: recordId }] },
    }),
  ).toMatchObject({ error: "conflict" });
  const by = h.by();
  await service.create(h.by(), {
    kind: "note",
    content: { ...input, relations: [{ type: "depends_on", target: idFor("ctx", by.key) }] },
  });
  expect(
    await service.create(by, { kind: "note", content: input, sensitivity: "restricted" }),
  ).toMatchObject({ error: "conflict" });
  bytes.clear();
  expect(await service.get(recordId, async () => false)).toBeUndefined();
  expect((await service.view()).count()).toBe(2);
});

it("rejects a changed scope, length, content digest or revision digest", async () => {
  const { handle, bytes } = prepareRestricted("ctx_1", "note", 1, input);
  const blobs = { get: async () => ({ content: bytes, mediaType: "application/json" }) };
  for (const changed of [
    { ...handle, scope: { level: "team" as const } },
    { ...handle, digest: sha256("other") },
    { ...handle, blob: { ...handle.blob, sizeBytes: bytes.length - 1 } },
    { ...handle, blob: { ...handle.blob, sha256: sha256("bad") } },
  ])
    await expect(hydrateRestricted(changed, blobs)).rejects.toThrow("unavailable");
});
