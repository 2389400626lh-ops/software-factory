import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { ModelKey, Repo } from "../src/model.ts";
import { fixture } from "./fixture.ts";

it("seals all BYO credentials and persists their tombstones", async () => {
  const f = await fixture();
  try {
    const c = f.client();
    await c.register();
    const w = await c.workspace(),
      root = `/api/hosted/workspaces/${w.id}`;
    const sensitive: string[] = [];
    for (const [provider, prefix] of [
      ["anthropic", "sk-ant-"],
      ["openai", "sk-"],
      ["gemini", "AIza"],
    ] as const)
      for (const authKind of ["api_key", "subscription"]) {
        const secret = `${prefix}test-hosted-${authKind}`;
        sensitive.push(secret);
        const { key } = await c.json<{ key: ModelKey }>("PUT", `${root}/model-keys`, {
          provider,
          authKind,
          secret,
        });
        expect(JSON.stringify(key)).not.toContain(secret);
        expect(key.billingOrigin).toBe("byo");
        const path = `${root}/model-keys/${key.id}`;
        expect((await c.json<{ key: ModelKey }>("POST", `${path}/verify`, {})).key.status).toBe(
          "verified",
        );
        expect((await readFile(join(f.dir, "catalog.sqlite"))).includes(Buffer.from(secret))).toBe(
          false,
        );
        await c.json("DELETE", path);
        await c.json("POST", `${path}/verify`, {}, 404);
      }
    for (const forge of ["github", "gitlab", "bitbucket"]) {
      const token = `test-forge-${forge}`,
        webhookSecret = `test-hook-${forge}`;
      sensitive.push(token, webhookSecret);
      const { repo } = await c.json<{ repo: Repo }>(
        "POST",
        `${root}/repos`,
        { forge, authMode: "oauth", fullName: "acme/service", token, webhookSecret },
        201,
      );
      const path = `${root}/repos/${repo.id}`;
      expect((await c.json<{ repo: Repo }>("POST", `${path}/verify`, {})).repo.status).toBe(
        "verified",
      );
      const list = await c.json<{ repos: Repo[] }>("GET", `${root}/repos`);
      expect(JSON.stringify(list)).not.toContain(token);
      expect(JSON.stringify(list)).not.toContain(webhookSecret);
      await c.json("DELETE", path);
      await c.json("POST", `${path}/verify`, {}, 404);
    }
    expect((await c.json<{ keys: ModelKey[] }>("GET", `${root}/model-keys`)).keys).toEqual([]);
    expect((await c.json<{ repos: Repo[] }>("GET", `${root}/repos`)).repos).toEqual([]);
    const bytes = await readFile(join(f.dir, "catalog.sqlite"));
    for (const s of sensitive) expect(bytes.includes(Buffer.from(s))).toBe(false);
    expect(bytes.toString("latin1")).toContain('"revision":2,"sealed":null');
  } finally {
    await f.close();
  }
});

it("accepts authenticated repo deliveries without an Origin, and rejects them after disconnect", async () => {
  const f = await fixture();
  try {
    const c = f.client();
    await c.register();
    const w = await c.workspace(),
      root = `/api/hosted/workspaces/${w.id}/repos`;
    const { repo } = await c.json<{ repo: Repo }>(
      "POST",
      root,
      {
        forge: "gitlab",
        fullName: "sample/service",
        authMode: "pat",
        token: "test-token-forge",
        webhookSecret: "test-hook-verification",
      },
      201,
    );
    const send = (token: string) =>
      fetch(repo.webhookUrl, { method: "POST", headers: { "x-gitlab-token": token }, body: "{}" });
    expect((await send("wrong")).status).toBe(401);
    expect((await send("test-hook-verification")).status).toBe(202);
    expect((await send("test-hook-verification")).status).toBe(202);
    await c.json("DELETE", `${root}/${repo.id}`);
    expect((await send("test-hook-verification")).status).toBe(404);
  } finally {
    await f.close();
  }
});
