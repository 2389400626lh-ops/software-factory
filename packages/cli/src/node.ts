import { randomUUID } from "node:crypto";
import { link, readFile, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { API_ROUTES } from "@agentrail/contracts";
import {
  DEVICE_ROUTES,
  deviceFingerprint,
  deviceKey,
  httpsOrigin,
  httpsTransport,
  isNodeId,
  parseJson,
  requestOverUnix,
} from "@agentrail/sync";
import type { Outcome } from "./main.ts";
import type { NodeArgs } from "./node-args.ts";
import { defaultStateDir } from "./up.ts";

type Profile = { node: string; origin: string };
export function readDeviceProfile(stateDir: string): Promise<Profile> {
  return readProfile(join(stateDir, "device-peer.json"));
}

async function readProfile(path: string): Promise<Profile> {
  const value = JSON.parse(await readFile(path, "utf8"));
  if (!value || !isNodeId(value.node) || typeof value.origin !== "string")
    throw new Error("invalid device profile");
  return { node: value.node, origin: httpsOrigin(value.origin) };
}

/** Reserve the destination before presenting the one-use token so a lost reply can be recovered. */
async function bindProfile(dir: string, profile: Profile) {
  const path = join(dir, "device-origin.json"),
    temp = `${path}.${randomUUID()}`;
  await writeFile(temp, JSON.stringify(profile), { mode: 0o600, flag: "wx" });
  try {
    await link(temp, path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  } finally {
    await rm(temp, { force: true });
  }
  const bound = await readProfile(path);
  if (bound.origin !== profile.origin)
    throw new Error("state directory belongs to another coordinator");
  return bound;
}

export async function nodeCommand(
  args: NodeArgs,
  io: { cwd: string; ca?: Buffer | string },
): Promise<Outcome> {
  const dir = args.stateDir ? resolve(io.cwd, args.stateDir) : defaultStateDir(io.cwd);
  const fail = (stderr: string) => ({
    code: 1,
    stdout: "",
    stderr: `factory node: ${stderr}\n`,
  });
  try {
    let response: Awaited<ReturnType<typeof requestOverUnix>>;
    let success = "";
    let expectedBinding: { node: string; key: string } | undefined;
    if (args.kind === "forget" || args.kind === "token") {
      if (args.coordinator !== undefined) {
        const origin = new URL(args.coordinator);
        if (
          !["http:", "https:"].includes(origin.protocol) ||
          origin.username ||
          origin.password ||
          origin.pathname !== "/" ||
          origin.search ||
          origin.hash
        )
          return fail("--coordinator needs an HTTP or HTTPS origin");
        if (args.kind === "forget" && !isNodeId(args.node)) return fail("invalid node id");
        const path =
          args.kind === "forget"
            ? API_ROUTES.nodeForget.replace(":id", encodeURIComponent(args.node))
            : API_ROUTES.nodeTokens;
        const res = await fetch(new URL(path, origin), {
          method: "POST",
          headers: {
            origin: origin.origin,
            ...(args.kind === "token" && { "content-type": "application/json" }),
          },
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
          ...(args.kind === "token" && {
            body: JSON.stringify({
              role: args.role,
              ...(args.userId && { userId: args.userId }),
              pools: args.pools,
              tags: args.tags ?? [],
            }),
          }),
        });
        if (!res.ok) return fail(`coordinator refused ${args.kind} (HTTP ${res.status})`);
        const body: unknown = await res.json();
        if (!body || typeof body !== "object") return fail(`invalid ${args.kind} response`);
        if (args.kind === "token" && "token" in body && typeof body.token === "string")
          success = body.token;
        else if (args.kind === "forget" && "ok" in body && body.ok === true)
          success = `Forgot ${args.node}`;
        else return fail(`invalid ${args.kind} response`);
        return { code: 0, stdout: `${success}\n`, stderr: "" };
      }
      const payload =
        args.kind === "forget"
          ? { node: args.node }
          : {
              role: args.role,
              ...(args.userId && { userId: args.userId }),
              pools: args.pools,
              tags: args.tags ?? [],
            };
      response = await requestOverUnix(join(dir, "node-admin.sock"), {
        timeoutMs: 10_000,
        path: `/nodes/${args.kind}`,
        method: "POST",
        body: Buffer.from(JSON.stringify(payload)),
      });
      success = args.kind === "forget" ? `Forgot ${args.node}` : "";
    } else {
      const origin = args.kind === "join" ? httpsOrigin(args.origin) : undefined;
      const key = await deviceKey(dir);
      const name = hostname().split(".")[0];
      const profile = origin
        ? await bindProfile(dir, {
            origin,
            node: isNodeId(name) ? name : `device-${deviceFingerprint(key).slice(7, 19)}`,
          })
        : await readProfile(join(dir, "device-origin.json"));
      expectedBinding = { node: profile.node, key: deviceFingerprint(key) };
      const transport = httpsTransport({
        node: profile.node,
        key,
        ...(io.ca ? { ca: io.ca } : {}),
      });
      response = await transport.request(
        { transport: "https", origin: profile.origin },
        {
          method: "POST",
          path: DEVICE_ROUTES[args.kind],
          ...(args.kind === "join" ? { body: Buffer.from(JSON.stringify(args.token)) } : {}),
        },
      );
      success = (args.kind === "join" ? "Joined " : "Retired ") + profile.node;
    }
    if (!response.ok) return fail(response.error.message);
    const result = parseJson(response.value.body)?.value;
    if (
      response.value.status !== 200 ||
      !result ||
      typeof result !== "object" ||
      !("ok" in result) ||
      result.ok !== true ||
      !("value" in result)
    )
      return fail(`coordinator refused ${args.kind} (HTTP ${response.value.status})`);
    if (expectedBinding) {
      const binding = result.value;
      if (
        !binding ||
        typeof binding !== "object" ||
        !("node" in binding) ||
        !("key" in binding) ||
        binding.node !== expectedBinding.node ||
        binding.key !== expectedBinding.key
      )
        return fail("coordinator confirmed a different device binding");
      const active = join(dir, "device-peer.json");
      if (args.kind === "join") {
        try {
          await link(join(dir, "device-origin.json"), active);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        }
      } else {
        await rm(active, { force: true });
        await rm(join(dir, "device-origin.json"), { force: true });
        await rm(join(dir, "device-key.pem"), { force: true });
      }
    }
    if (args.kind === "token") {
      if (typeof result.value !== "string") return fail("invalid token response");
      success = result.value;
    }
    return { code: 0, stdout: `${success}\n`, stderr: "" };
  } catch (e) {
    return fail(e instanceof Error ? e.message : "node command failed");
  }
}
