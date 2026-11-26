// How blobs travel to a replica (ADR-0013): fetched on first view from the coordinator's blob
// route, checked against their hash, cached; `pin` keeps a run readable offline; a tombstone
// drops the cached copy. The route serves replicas only, and only blobs the log references.
import type { Sha256 } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  BlobUnavailable,
  type InboundPeerRequest,
  MEDIA_TYPE_HEADER,
  referencedBlobs,
  replicaBlobs,
  SYNC_ROUTES,
  type SyncErrorBody,
  sourceLog,
  syncRoutes,
  syncServer,
  unixAuthenticator,
} from "../src/index.ts";
import {
  add,
  body,
  inWorld,
  memoryBlobs,
  noteBlobs,
  tapped,
  until,
  type World,
} from "./support.ts";

const TIMEOUT = 30_000;
const blobPath = (hash: string) => SYNC_ROUTES.blob.replace(":hash", encodeURIComponent(hash));
const blobRequests = (w: World) => w.served.filter((r) => r.path.startsWith("/sync/v1/blobs/"));

/** Stores a blob on the coordinator. `referenced`: an event in the log names it. */
async function stored(w: World, text: string, mediaType: string, referenced = true) {
  const hash = await w.blobs.store.put(text, mediaType);
  if (referenced) w.referenced.add(hash);
  return hash;
}

describe("the blob route", () => {
  it(
    "serves a replica any referenced blob with its media type; an unreferenced, unknown or malformed one is a 404",
    () =>
      inWorld(async (w) => {
        const plan = await stored(w, "the plan", "text/markdown");
        const orphan = await stored(w, "an upload nothing references", "text/plain", false);
        const get = async (hash: string) => {
          const answer = await w.transport.request(w.address, {
            method: "GET",
            path: blobPath(hash),
          });
          if (!answer.ok) throw new Error(answer.error.message);
          return answer.value;
        };
        const found = await get(plan);
        expect(found.status).toBe(200);
        expect(new TextDecoder().decode(found.body)).toBe("the plan");
        expect(found.headers[MEDIA_TYPE_HEADER]).toBe("text/markdown");
        // One answer whether the blob is unreferenced, unknown or not a hash: nothing to probe.
        for (const hash of [orphan, `sha256:${"0".repeat(64)}`, "plan.md"]) {
          const missing = await get(hash);
          expect(missing.status).toBe(404);
          expect(body<SyncErrorBody>(missing).error.code).toBe("not_found");
        }
        // Referenced, but the log tombstoned it since.
        w.referenced.delete(plan);
        expect((await get(plan)).status).toBe(404);
      }),
    TIMEOUT,
  );

  it(
    "refuses a worker: it reads blobs under its lease, not here, and never the log or a commit",
    () =>
      inWorld(async (w) => {
        const plan = await stored(w, "the plan", "text/markdown");
        await w.coordinator.handle(add("k1", "hello"));
        const head = await w.coordinator.head();
        // The same routes, behind a listener whose local peers are workers.
        const handle = syncServer({
          authenticator: unixAuthenticator({ roles: ["worker"], pools: ["laptop"] }),
          routes: [
            syncRoutes({
              log: sourceLog(w.coordinator, "mini"),
              blobs: { store: w.blobs.store, referenced: async () => true },
              clock: w.clock,
            }),
          ],
        });
        const call = (method: string, path: string, payload?: unknown) =>
          handle({ transport: "unix", declaredNode: "worker-1", uid: 501 }, {
            method,
            path,
            headers: {},
            body: new TextEncoder().encode(payload === undefined ? "" : JSON.stringify(payload)),
            signal: new AbortController().signal,
          } satisfies InboundPeerRequest);
        for (const path of [
          blobPath(plan),
          SYNC_ROUTES.log,
          `/sync/v1/commits/writer/1?chain=${encodeURIComponent(head?.chain ?? "")}`,
        ]) {
          const refused = await call("GET", path);
          expect(refused.status, path).toBe(403);
          expect(body<SyncErrorBody>(refused).error.code, path).toBe("forbidden");
        }
        // Hello answers a worker, granting what it holds of what it asked for.
        const hello = { protocol: 1, version: "0.0.0", roles: ["worker", "replica"], clock: 100 };
        const welcome = await call("POST", SYNC_ROUTES.hello, hello);
        expect(welcome.status).toBe(200);
        expect(body<{ value: { granted: string[] } }>(welcome).value.granted).toEqual(["worker"]);
        // Paths no group serves are 404 whatever the method, and a route's wrong method is 400.
        expect((await call("POST", "/sync/v1/worker/claim", {})).status).toBe(404);
        expect((await call("GET", "/sync/v1/nothing")).status).toBe(404);
        expect((await call("GET", "/api/v0/events")).status).toBe(404);
        expect((await call("POST", SYNC_ROUTES.log, {})).status).toBe(400);
        expect((await call("GET", SYNC_ROUTES.hello)).status).toBe(400);
        // A worker group mounted beside these takes the paths under its longer prefix.
        const both = syncServer({
          authenticator: unixAuthenticator({ roles: ["worker"] }),
          routes: [
            syncRoutes({ log: sourceLog(w.coordinator, "mini"), clock: w.clock }),
            {
              prefix: SYNC_ROUTES.worker,
              handle: async (peer, request) => ({
                status: 200,
                headers: {},
                body: new TextEncoder().encode(`${peer.node} ${request.path}`),
              }),
            },
          ],
        });
        const routed = await both(
          { transport: "unix", declaredNode: "worker-1" },
          {
            method: "POST",
            path: "/sync/v1/worker/claim",
            headers: {},
            body: new Uint8Array(),
            signal: new AbortController().signal,
          },
        );
        expect(new TextDecoder().decode(routed.body)).toBe("worker-1 /sync/v1/worker/claim");
        // A route that throws is a 503 without its details.
        const errors: unknown[] = [];
        const broken = syncServer({
          authenticator: unixAuthenticator({ roles: ["worker"] }),
          routes: [
            {
              prefix: "/sync/v1",
              handle: async () => {
                throw new Error("test-token-not-for-the-wire");
              },
            },
          ],
          onError: (error) => errors.push(error),
        });
        const failed = await broken(
          { transport: "unix", declaredNode: "worker-1" },
          {
            method: "GET",
            path: SYNC_ROUTES.log,
            headers: {},
            body: new Uint8Array(),
            signal: new AbortController().signal,
          },
        );
        expect(failed.status).toBe(503);
        expect(new TextDecoder().decode(failed.body)).not.toContain("test-token");
        expect(errors.length).toBe(1);
        // A caller the transport can't name is refused before any route.
        const unnamed = await handle(
          { transport: "unix", declaredNode: "", uid: 501 },
          {
            method: "GET",
            path: SYNC_ROUTES.log,
            headers: {},
            body: new Uint8Array(),
            signal: new AbortController().signal,
          },
        );
        expect(unnamed.status).toBe(403);
      }),
    TIMEOUT,
  );
});

describe("a replica's blob store", () => {
  it(
    "fetches on first view, checks the hash, caches, and then reads offline",
    () =>
      inWorld(async (w) => {
        const plan = await stored(w, "the plan", "text/markdown");
        const cache = memoryBlobs();
        const blobs = replicaBlobs({
          cache: cache.store,
          transport: w.transport,
          coordinator: w.address,
        });
        expect(cache.held.size).toBe(0);
        const first = await blobs.get(plan);
        expect(first && new TextDecoder().decode(first.content)).toBe("the plan");
        expect(first?.mediaType).toBe("text/markdown");
        expect(blobRequests(w).length).toBe(1);
        // The second view is local.
        expect((await blobs.get(plan))?.mediaType).toBe("text/markdown");
        expect(blobRequests(w).length).toBe(1);
        // A blob the coordinator doesn't serve is missing, not an error.
        expect(await blobs.get(`sha256:${"1".repeat(64)}`)).toBeNull();
        // What the replica stores itself stays local.
        const own = await blobs.put("a local note", "text/plain");
        expect((await blobs.get(own))?.mediaType).toBe("text/plain");

        await w.stopCoordinator();
        // Cached: still readable. Not cached: unavailable, which the server answers 503.
        expect((await blobs.get(plan))?.mediaType).toBe("text/markdown");
        const uncached = `sha256:${"2".repeat(64)}` as Sha256;
        await expect(blobs.get(uncached)).rejects.toBeInstanceOf(BlobUnavailable);
        await expect(blobs.get(uncached)).rejects.toThrow(
          /not cached, and the coordinator is unreachable/,
        );
        await w.startCoordinator();
      }),
    TIMEOUT,
  );

  it(
    "never caches or returns bytes that don't hash to what was asked for",
    () =>
      inWorld(async (w) => {
        const plan = await stored(w, "the plan", "text/markdown");
        const cache = memoryBlobs();
        const blobs = replicaBlobs({
          cache: cache.store,
          coordinator: w.address,
          transport: tapped(w.transport, {
            answer: (_request, response) =>
              response.status === 200
                ? { ...response, body: new TextEncoder().encode("another plan") }
                : undefined,
          }),
        });
        await expect(blobs.get(plan)).rejects.toThrow(/another hash/);
        expect(cache.held.size).toBe(0);
        expect(await blobs.pin([plan])).toEqual({ fetched: 0, missing: [plan] });
      }),
    TIMEOUT,
  );

  it(
    "pin fetches every blob a run's events reference, so the run stays readable offline",
    () =>
      inWorld(async (w) => {
        const plan = await stored(w, "the plan", "text/markdown");
        const transcript = await stored(w, "the transcript", "application/jsonl");
        const elsewhere = await stored(w, "another run's plan", "text/markdown");
        const lost = await stored(
          w,
          "an artifact the coordinator no longer serves",
          "text/plain",
          false,
        );
        await w.coordinator.handle(add("k1", "planned", "run-1", plan));
        await w.coordinator.handle(add("k2", "ran", "run-1", transcript));
        await w.coordinator.handle(add("k3", "ran again", "run-1", transcript));
        await w.coordinator.handle(add("k4", "lost", "run-1", lost));
        await w.coordinator.handle(add("k5", "planned", "run-2", elsewhere));
        await w.sync();

        const cache = memoryBlobs();
        const blobs = replicaBlobs({
          cache: cache.store,
          transport: w.transport,
          coordinator: w.address,
        });
        // The run's blobs, from the replica's own log.
        const run = (await w.replica.history()).filter((event) => event.stream === "run-1");
        const hashes = referencedBlobs(run, noteBlobs);
        expect(hashes).toEqual([plan, transcript, lost]);
        expect(await blobs.pin(hashes)).toEqual({ fetched: 2, missing: [lost] });
        expect([...cache.held.keys()].sort()).toEqual([plan, transcript].sort());
        // Pinning again fetches nothing it holds.
        const before = blobRequests(w).length;
        expect(await blobs.pin([plan, transcript])).toEqual({ fetched: 0, missing: [] });
        expect(blobRequests(w).length).toBe(before);

        await w.stopCoordinator();
        for (const hash of [plan, transcript]) expect(await blobs.get(hash)).not.toBeNull();
        // Offline, a blob that was never pinned is reported missing, not thrown.
        expect(await blobs.pin([elsewhere])).toEqual({ fetched: 0, missing: [elsewhere] });
        await w.startCoordinator();
      }),
    TIMEOUT,
  );

  it(
    "the replicator pins the blobs of pinned events as their commits arrive, and drops a tombstoned blob",
    () =>
      inWorld(async (w) => {
        const plan = await stored(w, "the plan", "text/markdown");
        const other = await stored(w, "an unpinned run's plan", "text/markdown");
        await w.coordinator.handle(add("k1", "planned", "run-1", plan));
        await w.coordinator.handle(add("k2", "planned", "run-2", other));
        const cache = memoryBlobs();
        const blobs = replicaBlobs({
          cache: cache.store,
          transport: w.transport,
          coordinator: w.address,
        });
        const run = w.replicate(
          {
            pinned: (event) => event.stream === "run-1",
            // In this domain, a note whose text is `drop <hash>` tombstones that blob.
            tombstoned: (event) => {
              const text = (event.payload as { text?: string } | null)?.text ?? "";
              return text.startsWith("drop ") ? [text.slice(5) as Sha256] : [];
            },
          },
          { blobRefs: noteBlobs, blobs },
        );
        await until(w.caughtUp, "the copy");
        await until(() => cache.held.has(plan), "the pinned blob");
        expect([...cache.held.keys()]).toEqual([plan]);

        await w.coordinator.handle(add("k3", `drop ${plan}`, "run-1"));
        await until(w.caughtUp, "the tombstone");
        await until(() => !cache.held.has(plan), "the cached copy to be dropped");
        await run.stop();
      }),
    TIMEOUT,
  );

  it(
    "survives a rebuild: the log is copied again, the blob cache is kept",
    () =>
      inWorld(async (w) => {
        const plan = await stored(w, "the plan", "text/markdown");
        await w.coordinator.handle(add("k1", "planned", "run-1", plan));
        await w.sync();
        const cache = memoryBlobs();
        const blobs = replicaBlobs({
          cache: cache.store,
          transport: w.transport,
          coordinator: w.address,
        });
        expect(await blobs.pin([plan])).toEqual({ fetched: 1, missing: [] });
        const run = w.replicate({}, { blobRefs: noteBlobs, blobs });
        const rebuilt = await run.rebuild();
        expect(rebuilt.ok && rebuilt.value.exported).toBe(2);
        await until(w.caughtUp, "the rebuilt replica");
        await run.stop();
        // Nothing was fetched again: the bytes never left.
        expect(blobRequests(w).length).toBe(1);
        expect((await blobs.get(plan))?.mediaType).toBe("text/markdown");
      }),
    TIMEOUT,
  );

  it("a replica's node doesn't serve blobs: it answers not_coordinator", async () => {
    await inWorld(
      async (w) => {
        const answer = await w.transport.request(w.address, {
          method: "GET",
          path: blobPath(`sha256:${"0".repeat(64)}`),
        });
        expect(answer.ok && answer.value.status).toBe(409);
        expect(answer.ok && body<SyncErrorBody>(answer.value).error.code).toBe("not_coordinator");
      },
      { engineOptions: { role: "replica" } },
    );
  });
});
