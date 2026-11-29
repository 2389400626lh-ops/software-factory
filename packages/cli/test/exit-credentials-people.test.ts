// Synthetic webhook signing key and receiver for the notification boundary in ADR-0016.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coreSource } from "@agentrail/server";
import { expect, it } from "vitest";
import {
  canary,
  matches,
  webhookKeySpellings,
} from "../../redteam/test/exit-credentials-canary.ts";
import { owner, setup } from "../../workflow/test/fixture.ts";
import { wirePeople } from "../src/up-people.ts";
import { directoryNow } from "../src/up-serve-workers.ts";

it("checkpoints webhook retries and dead letters without retaining the signing key or response body", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "sf-p2-52b-people-"));
  const path = join(stateDir, "people-outbox.json");
  const key = Buffer.from(canary("outbound-signing"));
  const diagnostic = canary("receiver-diagnostic");
  const secrets = new Map([...webhookKeySpellings(key), ["receiver body", diagnostic]]);
  const t = await setup();
  const source = await coreSource(t.store, { owner });
  let now = Date.UTC(2026, 0, 1);
  const pending: string[] = [];
  const deliveryIds: string[] = [];
  const warnings: string[] = [];
  const people = await wirePeople({
    stateDir,
    owner,
    source,
    coordinator: t.coordinator,
    directory: directoryNow(t.store, owner),
    webBaseUrl: "https://factory.example.test",
    now: () => now,
    onWarning: (message) => warnings.push(message),
    webhooks: [{ id: "one", url: "https://hook.example.test", secret: key }],
    async transport(_url, init) {
      pending.push(await readFile(path, "utf8"));
      const headers = new Headers(init.headers);
      if (!headers.get("webhook-signature")?.startsWith("v1,"))
        throw Error("missing webhook signature");
      deliveryIds.push(headers.get("webhook-id") ?? "");
      return new Response(diagnostic, { status: 400 });
    },
  });
  try {
    const runId = await t.submit();
    await source.sync();
    await people.poll();
    const first = JSON.parse(pending[0] ?? "");
    const ids = [...deliveryIds];
    expect(ids.length).toBeGreaterThan(0);
    expect(
      first.pending.map((row: { job: { delivery: { id: string } } }) => row.job.delivery.id),
    ).toEqual(ids);
    now += 24 * 60 * 60 * 1000;
    await people.poll();
    const checkpoint = await readFile(path, "utf8");
    const state = JSON.parse(checkpoint);
    expect(state.pending).toEqual([]);
    expect(state.deadLetters).toHaveLength(ids.length);
    for (const [index, id] of ids.entries()) {
      expect(id).toMatch(/^msg_/);
      expect(state.deadLetters[index]).toMatchObject({
        destination: "one",
        delivery: { id },
        attempts: 2,
        error: { code: "webhook_http", status: 400 },
      });
    }
    expect(deliveryIds).toEqual([...ids, ...ids]);
    expect(JSON.parse(state.deadLetters[0].delivery.body).data).toEqual({ runId, to: "queued" });
    for (const output of [...pending, checkpoint, ...warnings]) {
      expect(matches(output, secrets)).toEqual([]);
    }
  } finally {
    await people.stop();
    await rm(stateDir, { recursive: true, force: true });
  }
});
