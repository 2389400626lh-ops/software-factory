import { engine } from "@agentrail/core";
import { memoryStore } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { deviceDirectory, directoryDomain, type TeamCommand } from "../src/index.ts";

it("requires current nodes.manage at mint and redemption, expires unused tokens and consumes once under contention", async () => {
  const store = memoryStore();
  try {
    let time = Date.now();
    const now = () => time;
    const core = engine(store, "coordinator", directoryDomain(), now);
    const directory = deviceDirectory(core, now);
    const admin = {
      actor: { kind: "user", id: "alice.chen" },
      authenticatedBy: { kind: "owner_socket" },
    } as const;
    const cmd = (key: string, body: TeamCommand) =>
      core.handle({
        key,
        stream: "directory",
        actor: admin.actor,
        body: { ...body, authenticatedBy: admin.authenticatedBy },
      });
    await cmd("init", {
      kind: "initialize",
      id: admin.actor.id,
      github: { kind: "github", id: 123, login: "alice" },
    });
    const other = {
      actor: { kind: "user", id: "bob.dev" },
      authenticatedBy: { kind: "github", login: "bob", id: 124 },
    } as const;
    const grant = { role: "worker" as const, pools: ["default"], tags: ["linux"] };
    const binding = { node: "laptop", key: `sha256:${"a".repeat(64)}` };
    await expect(directory.mint(other, grant)).rejects.toThrow("nodes.manage");
    await cmd("add", {
      kind: "add_user",
      user: { id: other.actor.id, roles: ["admin"], identities: [other.authenticatedBy] },
    });
    const outstanding = await directory.mint(other, grant);
    await cmd("demote", { kind: "set_roles", id: other.actor.id, roles: ["viewer"] });
    await expect(directory.join(binding, outstanding)).rejects.toThrow("nodes.manage");
    const expired = await directory.mint(admin, grant);
    time += 300_000;
    await expect(directory.join(binding, expired)).rejects.toThrow("expired");
    const token = await directory.mint(admin, grant);
    const replay = await Promise.allSettled([
      directory.join(binding, token),
      directory.join(binding, token),
    ]);
    expect(replay.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(await directory.grant(binding)).toEqual(grant);
    await expect(directory.forget(other, binding.node)).rejects.toThrow("nodes.manage");
    await directory.forget(admin, binding.node);
    await expect(directory.join(binding, await directory.mint(admin, grant))).rejects.toThrow(
      "already registered",
    );
  } finally {
    await store.close();
  }
});
