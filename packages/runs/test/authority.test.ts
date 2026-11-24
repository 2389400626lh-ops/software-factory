import { expect, it } from "vitest";
import { engine } from "../../core/src/index.ts";
import { backends, withStores } from "../../core/test/stores.ts";
import { type Command, runDomain } from "../src/index.ts";
import { config, sys, user } from "./fixture.ts";

for (const backend of backends)
  it(`keeps coordinator and worker command authority distinct on ${backend}`, async () =>
    withStores(backend, async (open) => {
      const db = await open();
      try {
        let now = 100;
        const app = engine(db, "local", runDomain, () => now);
        const stream = "run:example";
        const cmd = (revision: number, command: Command) => ({
          stream,
          key: `${revision}-${command.type}`,
          actor: sys,
          body: { revision, command },
        });
        await app.handle(cmd(0, { type: "create", config }));
        const claim = await app.leases.claim(stream, "w", 10);
        if (!claim.ok) throw Error("expected a lease");
        await app.handle(cmd(1, { type: "start" }));
        const provision = cmd(2, { type: "provisioned" });
        // The worker transport can receive a malformed frame at runtime.
        expect((await Reflect.apply(app.handleWorker, undefined, [provision])).ok).toBe(false);
        expect((await app.handleWorker(provision, claim.lease)).ok).toBe(true);
        const cancel = { ...cmd(3, { type: "cancel" }), actor: user("alice") };
        expect((await app.handleWorker(cancel, claim.lease)).ok).toBe(false);
        now = 110;
        const stall = await app.handle(cmd(3, { type: "lease_expired" }));
        expect(stall.ok && stall.ids.length).toBe(1);
        await app.handle({ ...cancel, body: { ...cancel.body, revision: 4 } });
        expect((await app.projections(stream)).runs?.status).toBe("canceled");
      } finally {
        await db.close();
      }
    }));
