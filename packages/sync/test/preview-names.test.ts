/**
 * A tailnet worker's preview URL on its MagicDNS name (P2-49, P2-R2 L3): the tailnet authenticator
 * proves the node's names from WhoIs (`PeerIdentity.tailnetNames`), `grantOf` carries them into
 * the worker's grant (`WorkerGrant.tailnetNames`), and the coordinator records a preview only on
 * one of them. Without them a worker behind the relay is known by its host name alone, so its
 * MagicDNS URL is refused.
 *
 * WhoIs answers are factory-net's golden files (the Go tests' wire contract), each with a worker
 * grant; the dispatcher is the real one in team mode, called in-process as the worker routes call
 * it. Identities are synthetic.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isWhoIs, type NetClient, type WhoIs } from "@agentrail/net";
import type { DirectoryView, WorkerGrant } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { coordinatorFor } from "../../workflow/test/dispatch-harness.ts";
import { directoryOption, PRIYA, seedTeam } from "../../workflow/test/team-fixture.ts";
import {
  FACTORY_CAPABILITY,
  grantOf,
  memoryNodeKeys,
  type PeerIdentity,
  tailnetAuthenticator,
} from "../src/index.ts";

const testdata = fileURLToPath(
  new URL("../../../go/factory-net/internal/api/testdata/", import.meta.url),
);
/** A golden WhoIs answer, with a worker grant for the harness's pool. */
function golden(name: "whois-user.json" | "whois-tagged.json"): WhoIs {
  const value: unknown = JSON.parse(readFileSync(join(testdata, name), "utf8"));
  if (!isWhoIs(value)) throw new Error(`${name} is not a WhoIs`);
  return { ...value, capMap: { [FACTORY_CAPABILITY]: [{ role: "worker", pools: ["local"] }] } };
}

/** Who the transport proves the caller at `addr` is, over the golden answers. */
async function proved(answers: Record<string, WhoIs>, addr: string, node: string) {
  const whois: NetClient["whois"] = async (at) => {
    const who = answers[at];
    return who
      ? { ok: true, value: who }
      : { ok: false, error: { code: "not_found", message: `no peer at ${at}`, status: 404 } };
  };
  // Tagged nodes and a person's machine with a worker grant need no directory role to work.
  const directory = () =>
    ({
      mode: "team",
      resolve: () => ({ kind: "user", id: "nobody" }),
      can: () => false,
    }) as unknown as DirectoryView;
  const auth = tailnetAuthenticator({ whois, directory, keys: memoryNodeKeys() });
  const who = await auth.authenticate({
    transport: "tailnet",
    declaredNode: node,
    remoteAddr: addr,
  });
  if (!who.ok) throw new Error(`not authenticated: ${who.error.message}`);
  return who.value;
}

/** A team coordinator with `worker` (admitted with `grant`) holding a run's attempt. */
async function holding(worker: string, grant: WorkerGrant) {
  const c = await coordinatorFor({ ttlMs: 6_000, engine: { directory: directoryOption } });
  await seedTeam(c.t.engine);
  const w = c.worker(worker, grant);
  await w.hello();
  await c.submit({ requester: PRIYA });
  await c.t.drain();
  const a = await w.assigned("a-1");
  const open = (url: string, port = 3000) => {
    const call = w.live.previewOpened;
    if (!call) throw new Error("the dispatcher has no previewOpened");
    return call(w.node, a.lease.fence, { port, url });
  };
  return { open };
}

describe("a tailnet worker's preview on its MagicDNS name (P2-49)", () => {
  const WORKER = "100.64.0.3:41000";
  const PERSON = "100.64.0.1:41000";
  const answers = { [WORKER]: golden("whois-tagged.json"), [PERSON]: golden("whois-user.json") };

  it("carries WhoIs's names from the authenticator into the grant", async () => {
    const peer: PeerIdentity = await proved(answers, WORKER, "worker-2");
    expect(peer.tailnetNames).toEqual(["worker-2", "worker-2.factory.internal"]);
    expect(grantOf(peer)).toMatchObject({
      key: "nWorker2",
      pools: ["local"],
      relay: true,
      tailnetNames: ["worker-2", "worker-2.factory.internal"],
    });
    // Over a Unix socket there are none.
    expect(
      grantOf({ transport: "unix", node: "box", key: "unix:501", roles: ["worker"] }),
    ).not.toHaveProperty("tailnetNames");
  });

  it("records the worker's MagicDNS preview URL, and refuses another node's", async () => {
    const peer = await proved(answers, WORKER, "worker-2");
    const { open } = await holding(peer.node, grantOf(peer));
    // Another node's names, the person's laptop on the same tailnet: refused, with the reason.
    for (const url of ["http://alice-laptop.factory.internal:7400", "http://alice-laptop:7400"]) {
      const refused = await open(url);
      expect(refused).toMatchObject({ ok: false, error: { code: "invalid_report" } });
      expect(JSON.stringify(refused)).toContain(
        "not on worker-2's own tailnet name (worker-2, worker-2.factory.internal)",
      );
    }
    // Its own MagicDNS name, which its preview publisher puts in the URL (up-previews.ts).
    expect(await open("http://worker-2.factory.internal:7400")).toMatchObject({ ok: true });
    // And its host name, on another port.
    expect(await open("http://worker-2:7401", 3001)).toMatchObject({ ok: true });
  });

  it("a person's machine serving as a worker is known by its own names, not the worker's", async () => {
    const peer = await proved(answers, PERSON, "alice-laptop");
    const { open } = await holding(peer.node, grantOf(peer));
    expect(await open("http://worker-2.factory.internal:7400")).toMatchObject({ ok: false });
    expect(await open("http://alice-laptop.factory.internal:7400")).toMatchObject({ ok: true });
  });
});
