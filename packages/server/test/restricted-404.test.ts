import { API_ROUTES } from "@agentrail/contracts";
import { hashBytes } from "@agentrail/workflow";
import { expect, it, vi } from "vitest";
import { memorySource, toEvents } from "../src/index.ts";
import { demoEvents, ORIGIN } from "./helpers.ts";
import { teamApp } from "./team-app.ts";

it("serves identical responses for unknown and unauthorized restricted hashes", async () => {
  const bytes = new TextEncoder().encode("restricted fixture");
  const hash = hashBytes(bytes);
  const source = memorySource(demoEvents());
  const fact = demoEvents().find(
    (event) => event.type === "artifact.recorded" && event.typeVersion === 1,
  );
  if (fact?.type !== "artifact.recorded" || fact.typeVersion !== 1)
    throw Error("missing demo artifact");
  source.append(
    toEvents(
      [
        {
          ...fact,
          payload: { manifest: { ...fact.payload.manifest, hash, sensitivity: "restricted" } },
        },
      ],
      "restricted",
    ),
  );
  const get = vi.fn(async () => ({ content: bytes, mediaType: "text/plain" }));
  const h = await teamApp({ source, blobs: { get } });
  const path = (key: string) => API_ROUTES.blob.replace(":hash", key);
  try {
    const unknown = await h.peer(path(hashBytes("unreferenced")));
    const hidden = await h.peer(path(hash));
    expect(unknown.status).toBe(404);
    expect(hidden.status).toBe(404);
    expect([...hidden.headers]).toEqual([...unknown.headers]);
    const notFound = { ok: false, error: { code: "not_found" } };
    expect(await unknown.json()).toEqual(notFound);
    expect(await hidden.json()).toEqual(notFound);
    expect(get).not.toHaveBeenCalled();
    const unauthenticated = await h.app.fetch(
      new Request(ORIGIN + path(hash), { headers: { host: new URL(ORIGIN).host } }),
    );
    expect(unauthenticated.status).toBe(401);
    h.role("maintainer");
    const live = await h.peer(path(hash));
    expect(live.status).toBe(200);
    expect(await live.text()).toBe("restricted fixture");
    source.append(
      toEvents(
        [
          {
            type: "artifact.tombstoned",
            typeVersion: 1,
            stream: `artifact:${hash}`,
            actor: { kind: "system", component: "retention" },
            payload: { hash, reason: "retention" },
          },
        ],
        "expire",
      ),
    );
    expect((await h.peer(path(hash))).status).toBe(410);
    h.role("viewer");
    expect(await (await h.peer(path(hash))).json()).toEqual(notFound);
  } finally {
    h.close();
  }
});
