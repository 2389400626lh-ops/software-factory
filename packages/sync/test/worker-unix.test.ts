/**
 * The worker protocol through the production transport (H2): `workerClient` and `leaseBlobs`
 * over `unixTransport`, to `syncServer` on a `unixListener`, with no test transport in between.
 * Hello, claim, an upload under the lease, a read of a blob the request names, the push records
 * and the report all reach their routes.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentStageOutcome, gitChangeHash } from "@agentrail/workflow";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SYNC_ROUTES, WORKER_ROUTES } from "../src/contract.ts";
import { syncServer } from "../src/routes.ts";
import { unixAuthenticator, unixListener, unixTransport } from "../src/unix.ts";
import { leaseBlobs, workerClient } from "../src/worker-client.ts";
import { coordinatorFor, HELLO, shaFor } from "./worker-harness.ts";

let dir = "";
let stop: AbortController;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sfw-"));
  stop = new AbortController();
});

afterEach(async () => {
  stop.abort();
  rmSync(dir, { recursive: true, force: true });
});

it("hello, claim, upload, push records and report reach the coordinator over a Unix socket", async () => {
  const c = await coordinatorFor();
  const socketPath = join(dir, "sync.sock");
  const serve = syncServer({
    authenticator: unixAuthenticator({ roles: ["worker"], pools: ["local"] }),
    // The routes of the coordinator as it is now (a restart replaces them).
    routes: [{ prefix: SYNC_ROUTES.worker, handle: (peer, req) => c.routes().handle(peer, req) }],
    onError: (e) => c.errors.push(e),
  });
  const up = await unixListener({ socketPath }).listen(serve, stop.signal);
  const transport = unixTransport({ node: "box-1" });
  const request = vi.spyOn(transport, "request");
  const options = { transport, coordinator: up.address };
  const service = workerClient(options);
  const remote = leaseBlobs(options);

  const welcome = await service.hello("box-1", HELLO);
  expect(welcome).toMatchObject({ ok: true, value: { pools: ["local"] } });
  const runId = await c.submit();
  const claimed = await service.claim(
    "box-1",
    { claimId: "c-1", free: 1, waitMs: 25_000 },
    new AbortController().signal,
  );
  expect(request).toHaveBeenLastCalledWith(
    up.address,
    expect.objectContaining({ path: WORKER_ROUTES.claim, timeoutMs: 170_000 }),
  );
  if (!claimed.ok || !claimed.value) throw new Error(`no assignment: ${JSON.stringify(claimed)}`);
  const a = claimed.value;
  expect(a.request.runId).toBe(runId);
  expect(a.lease.fence.holder).toBe("box-1");

  // The sandbox pushes through the lease's session; the worker reads the push records back.
  const head = shaFor(a.request);
  c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", head);
  const evidence = await service.pushes("box-1", a.lease.fence);
  expect(evidence).toMatchObject({ ok: true, value: { pushes: [{ newSha: head }] } });
  expect((await service.renew("box-1", a.lease.fence)).ok).toBe(true);

  // An upload under the lease, then a read of a blob the request doesn't name: refused (403).
  const transcript = await remote(a.lease.fence).put("turn 1\n", "application/x-ndjson");
  await expect(remote(a.lease.fence).get(`sha256:${"0".repeat(64)}`)).rejects.toThrow(/403/);

  const git = {
    repo: a.request.repo.slug,
    ref: a.request.pushRef ?? "",
    baseRef: a.request.repo.baseRef,
    baseSha: a.request.repo.baseSha,
    headSha: head,
  };
  const outcome: AgentStageOutcome = {
    kind: "submitted",
    artifacts: [{ name: "change", type: "git/change", hash: gitChangeHash(git), git }],
    usage: { costUsd: 0.25 },
    transcript: { kind: "transcript", hash: transcript, mediaType: "application/x-ndjson" },
  };
  const reported = await service.report("box-1", a.lease.fence, { outcome });
  expect(reported).toEqual({ ok: true, value: { leaseId: a.lease.leaseId, duplicate: false } });
  expect((await c.t.view(runId)).artifacts.change?.git?.commit).toBe(head);
  expect(c.errors).toEqual([]);
});
