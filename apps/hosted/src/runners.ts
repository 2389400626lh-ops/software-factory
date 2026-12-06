import { randomBytes, timingSafeEqual } from "node:crypto";
import { isIsolationMode } from "@agentrail/hosted-runner";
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
import type { HostedDirectory } from "./scim.ts";
import { digest } from "./storage.ts";

export function runnerView(r: RunnerRecord): LocalRunnerView {
  const { tokenHash: _, ownerId: _owner, generation: _generation, ...view } = r;
  return { ...view, status: runnerStatus(r) };
}

export function manageRunners(
  w: Workspace,
  role: Role,
  path: string[],
  method: string,
  b: Record<string, unknown>,
  origin: string,
  ownerId: string,
  directory?: HostedDirectory,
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
      ownerId,
      generation: directory?.capture(ownerId),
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

export function runnerEligible(runner: RunnerRecord, directory?: HostedDirectory) {
  return !directory || (!!runner.ownerId && directory.eligible(runner.ownerId, runner.generation));
}
export function identifyRunner(s: Catalog, auth: string | null, directory?: HostedDirectory) {
  const token = /^Bearer (sfr_[A-Za-z0-9_-]{43})$/.exec(auth ?? "")?.[1];
  if (!token) fail(401, "Invalid runner token");
  const hash = Buffer.from(digest(token));
  for (const w of s.workspaces) {
    const runner = w.runners?.find((r) => timingSafeEqual(hash, Buffer.from(r.tokenHash)));
    if (runner && runnerEligible(runner, directory)) return { w, runner };
  }
  return fail(401, "Invalid runner token");
}

export function updateCapabilities(r: RunnerRecord, input: unknown) {
  if (input === undefined) return;
  if (!input || typeof input !== "object" || Array.isArray(input))
    fail(400, "Invalid capabilities");
  const values = input as Record<string, unknown>;
  const capabilities = { ...r.capabilities };
  for (const name of ["docker", "claude", "codex"] as const) {
    const value = values[name];
    if (value === undefined) continue;
    if (typeof value !== "boolean") fail(400, "Invalid capability");
    capabilities[name] = value;
  }
  for (const name of ["os", "version", "arch", "libc"] as const) {
    if (values[name] !== undefined) {
      capabilities[name] = field(values, name, name === "version" ? 64 : 40).trim();
    }
  }
  if (values.isolation !== undefined) {
    if (typeof values.isolation !== "string" || !isIsolationMode(values.isolation))
      fail(400, "Invalid isolation");
    capabilities.isolation = values.isolation;
  }
  r.capabilities = capabilities;
}

/** A native worker consumes its reservation for the lifetime of the prepared job. */
export function nativeExecutor(
  w: Workspace,
  provider: import("@agentrail/runner-native").NativeProvider,
  driver: import("./executor.ts").PoolDriver,
): import("./executor.ts").HostedExecutor {
  return {
    apply: driver.apply,
    ...(driver.reconcile && { reconcile: driver.reconcile }),
    async prepare(task, signal) {
      signal?.throwIfAborted();
      const reservation = await provider.reserve({
        ...provider.placement,
        tenantId: w.tenantId,
        tenancy: "hosted-multi-tenant",
      });
      const sandbox = await reservation.create({
        ttlMs: 300000,
        network: { mode: "deny-all" },
        labels: { runId: task.runId },
      });
      try {
        signal?.throwIfAborted();
        return await driver.prepare(task, sandbox, signal);
      } finally {
        await sandbox.destroy();
      }
    },
  };
}
