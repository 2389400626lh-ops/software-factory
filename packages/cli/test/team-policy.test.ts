// Synthetic owner-socket coordinator following ADR-0019 §2.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEAM_API_ROUTES } from "@agentrail/contracts";
import { composeDomains, engine } from "@agentrail/core";
import { memoryStore } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { directoryDomain } from "../../directory/src/domain.ts";
import { ownerListener } from "../../server/src/listeners.ts";
import { OWNER_ID, teamApp } from "../../server/test/team-app.ts";
import { parseTeamPolicyArgs, teamPolicyCommand } from "../src/team-policy.ts";
import { wirePolicy } from "../src/up-policy.ts";

it("sets YAML and shows the document as JSON over the owner's socket using the composed domain", async () => {
  const dir = await mkdtemp(join(tmpdir(), "p247-"));
  const store = memoryStore();
  const w = wirePolicy();
  const core = engine(
    store,
    "coord",
    composeDomains([{ prefix: "directory", domain: directoryDomain() }, ...w.domains]),
  );
  await core.handle({
    key: "init",
    stream: "directory",
    actor: { kind: "user", id: OWNER_ID },
    body: {
      kind: "initialize",
      id: OWNER_ID,
      github: { kind: "github", login: "sam", id: 11 },
      authenticatedBy: { kind: "owner_socket" },
    },
  });
  const policy = w.attach(core);
  const h = await teamApp({ wave4: { policy } });
  const listener = await ownerListener(join(dir, "owner.sock"), h.app.fetchOn("owner_socket"));
  let out = "",
    err = "";
  const run = async (...argv: string[]) => {
    const parsed = parseTeamPolicyArgs([...argv, "--state-dir", dir]);
    if (parsed === "help" || !parsed.ok) throw Error("invalid args");
    out = "";
    err = "";
    return teamPolicyCommand(parsed.args, {
      cwd: dir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
    });
  };
  try {
    await writeFile(
      join(dir, "policy.yaml"),
      "apiVersion: factory/v1beta1\nkind: TeamPolicy\nspec: {}\n",
    );
    expect(await run("show")).toBe(0);
    expect(out).toContain("Team policy v0");
    expect(await run("show", "--json")).toBe(0);
    expect(JSON.parse(out)).toEqual({
      apiVersion: "factory/v1beta1",
      kind: "TeamPolicy",
      spec: {},
    });
    for (const extra of [
      [],
      ["--expect", "-1"],
      ["--expect", "1.2"],
      ["--expect", "9007199254740992"],
    ])
      expect(parseTeamPolicyArgs(["set", "policy.yaml", ...extra])).toMatchObject({ ok: false });
    expect(parseTeamPolicyArgs(["show", "--expect", "1"])).toMatchObject({ ok: false });
    expect(await run("set", "policy.yaml", "--expect", "0", "--reason", "test change")).toBe(0);
    expect(await run("show", "--json")).toBe(0);
    expect(JSON.parse(out)).toEqual({
      apiVersion: "factory/v1beta1",
      kind: "TeamPolicy",
      spec: {},
    });
    expect(await run("set", "policy.yaml", "--expect", "0")).toBe(1);
    expect(err).toContain("changed to version 1");
    expect(await run("set", "policy.yaml", "--expect", "1")).toBe(0);
    expect((await policy.read()).version).toBe(1);
    await writeFile(join(dir, "bad.json"), "{}");
    expect(await run("set", "bad.json", "--expect", "1")).toBe(1);
    expect(err).toContain("required");
    expect(parseTeamPolicyArgs(["show", "--reason", "oops"])).toMatchObject({ ok: false });
  } finally {
    await listener.close();
    h.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("reports engine refusals from a policy PUT", async () => {
  for (const [error, status] of [
    ["not-authority", 503],
    ["clock-ahead", 503],
    ["too-large", 409],
    ["key-conflict", 409],
  ] as const) {
    const service = wirePolicy().attach({
      projections: async () => ({}),
      handle: async () => ({ ok: false, error }),
    });
    const h = await teamApp({ wave4: { policy: service } });
    try {
      const response = await h.owner(TEAM_API_ROUTES.teamPolicy, {
        method: "PUT",
        body: { expect: 0, policy: {} },
      });
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ code: error });
    } finally {
      h.close();
    }
  }
});
