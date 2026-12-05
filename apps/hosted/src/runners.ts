import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  type Catalog,
  fail,
  field,
  id,
  type LocalRunnerView,
  now,
  type Role,
  type RunnerRecord,
  runnerStatus,
  type Workspace,
} from "./model.ts";
import { digest } from "./storage.ts";

export function runnerView(r: RunnerRecord): LocalRunnerView {
  const { tokenHash: _, ...view } = r;
  return { ...view, status: runnerStatus(r) };
}

export function manageRunners(
  w: Workspace,
  role: Role,
  path: string[],
  method: string,
  b: Record<string, unknown>,
  origin: string,
) {
  w.runners ??= [];
  const runners = w.runners;
  if (method === "GET" && !path.length) return Response.json({ runners: runners.map(runnerView) });
  if (!["owner", "admin", "maintainer"].includes(role)) fail(403, "Role required");
  if (method === "POST" && !path.length) {
    const name = field({ name: typeof b.name === "string" && b.name.trim() }, "name", 64);
    const token = `sfr_${randomBytes(32).toString("base64url")}`;
    const runner = {
      id: id(),
      name,
      tokenHash: digest(token),
      createdAt: now(),
      capabilities: { docker: false, claude: false, codex: false },
    };
    runners.push(runner);
    return Response.json(
      {
        runner: runnerView(runner),
        token,
        setupCommand: `bun apps/hosted/src/runner-cli.ts --url ${origin} --token ${token} --repo-dir /path/to/your/repo`,
      },
      { status: 201 },
    );
  }
  if (method === "DELETE" && path.length === 1) {
    const i = runners.findIndex((r) => r.id === path[0]);
    if (i < 0) fail(404, "Unknown runner");
    runners.splice(i, 1);
    return Response.json({ ok: true });
  }
  return fail(404, "Unknown runner route");
}

export function identifyRunner(s: Catalog, auth: string | null) {
  const token = /^Bearer (sfr_[A-Za-z0-9_-]{43})$/.exec(auth ?? "")?.[1];
  if (!token) fail(401, "Invalid runner token");
  const hash = Buffer.from(digest(token));
  for (const w of s.workspaces) {
    const runner = w.runners?.find((r) => timingSafeEqual(hash, Buffer.from(r.tokenHash)));
    if (runner) return { w, runner };
  }
  return fail(401, "Invalid runner token");
}

export function updateCapabilities(r: RunnerRecord, input: unknown) {
  if (input === undefined) return;
  if (!input || typeof input !== "object" || Array.isArray(input))
    fail(400, "Invalid capabilities");
  const values = input as Record<string, unknown>;
  for (const name of ["docker", "claude", "codex"] as const) {
    const value = values[name];
    if (value === undefined) continue;
    if (typeof value !== "boolean") fail(400, "Invalid capability");
    r.capabilities[name] = value;
  }
  if (values.os !== undefined) r.capabilities.os = field(values, "os", 40).trim();
}
