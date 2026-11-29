/** ADR-0020 wiring shared by the one-process worker and factory worker. */
import { lstat, readdir, readFile, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { Integrations } from "@agentrail/contracts";
import type { NetClient } from "@agentrail/net";
import { previewOwnerFile, previewOwnerPid, previewProcessStart } from "@agentrail/sandbox/preview";
import { createPreviewPublisher, type PreviewPublisher } from "@agentrail/workflow";

type PreviewNet = Pick<NetClient, "whois" | "expose" | "unexpose" | "status">;

type PreviewWiring = {
  publish: PreviewPublisher;
  reapOrphans(): Promise<void>;
};

function exited(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

async function orphaned(path: string, pid: number) {
  if (exited(pid)) return true;
  const start = await readFile(join(path, previewOwnerFile), "utf8").catch(() => "");
  if (!start) return false;
  const current = await previewProcessStart(pid);
  return current !== undefined && start !== current;
}

async function ownedDirectory(path: string) {
  const info = await lstat(path).catch(() => undefined);
  return info?.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o777) === 0o700;
}

async function sweepDirectories(
  ownerPid: (name: string) => number | undefined,
  exposed = new Set<string>(),
) {
  for (const name of await readdir("/tmp")) {
    const pid = ownerPid(name);
    if (pid === undefined) continue;
    const path = join("/tmp", name);
    if (!exposed.has(path) && (await ownedDirectory(path)) && (await orphaned(path, pid)))
      await rm(path, { recursive: true, force: true });
  }
}

export function wirePreviews(input: {
  mode: "solo" | "team" | "tailnet" | "https";
  /** Value of --preview-ports, an inclusive range such as 7400-7449. */
  previewPorts?: string;
  net?: PreviewNet;
  /** Stable across restarts of this worker. */
  node: string;
  /** Boot and PID namespace tag, defaulting to the current worker's. */
  previewNamespace?: string;
  https?: NonNullable<Integrations["web"]>["https"];
  configDir: string;
}): PreviewWiring | undefined {
  const range = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(input.previewPorts ?? "7400-7449");
  const first = Number(range?.[1]);
  const last = Number(range?.[2] ?? range?.[1]);
  if (!range || first < 1024 || last > 65535 || last < first)
    throw new Error("--preview-ports must be an inclusive range from 1024 to 65535");
  const ports = Array.from({ length: last - first + 1 }, (_, offset) => first + offset);
  const ownerPid = (name: string) =>
    previewOwnerPid(name, input.previewNamespace, { allowLegacy: true });
  if (input.mode === "solo")
    return {
      publish: createPreviewPublisher({ ports, mode: { kind: "solo" } }),
      reapOrphans: () => sweepDirectories(ownerPid),
    };
  const { net, https } = input;
  if (input.mode !== "tailnet" || !net) return undefined;
  const ownerFor = (identifier: number | string) => `factory-preview:${input.node}:${identifier}`;
  const owners = new Map<number, string>();
  const tls = typeof https === "object" ? "files" : https ? "tailnet-cert" : "none";
  const tlsFiles =
    typeof https === "object"
      ? {
          certFile: resolve(input.configDir, https.cert_file),
          keyFile: resolve(input.configDir, https.key_file),
        }
      : undefined;
  const publish = createPreviewPublisher({
    ports,
    mode: {
      kind: "tailnet",
      async whois(addr) {
        const r = await net.whois(addr);
        if (!r.ok || r.value.kind !== "user") return null;
        return { kind: "tailnet", id: r.value.user.id, login: r.value.user.loginName };
      },
      async expose(port, path) {
        const status = await net.status();
        const self = status.ok ? status.value.self : undefined;
        const hostname = self?.dnsName.replace(/\.$/, "") || (!https ? self?.hostName : undefined);
        if (!hostname)
          return {
            ok: false,
            error: { code: "preview_unavailable", message: "No worker tailnet name" },
          };
        const url = new URL(`${https ? "https" : "http"}://${hostname}:${port}`).origin;
        const owner = ownerFor(basename(dirname(path)));
        const result = await net.expose({
          port,
          target: `unix:${path}`,
          private: true,
          owner,
          tls,
          ...(tlsFiles ? { tlsFiles } : {}),
        });
        if (!result.ok) {
          if (["unreachable", "timeout", "bad_response"].includes(result.error.code)) {
            // The publication may have succeeded before its reply was lost.
            await net.unexpose(port, owner);
          }
          return result;
        }
        owners.set(port, owner);
        return { ok: true, value: { url } };
      },
      async unexpose(port) {
        const owner = owners.get(port);
        if (!owner) return;
        owners.delete(port);
        const result = await net.unexpose(port, owner);
        if (!result.ok && result.error.code !== "not_found") throw new Error(result.error.message);
      },
    },
  });
  return {
    publish,
    async reapOrphans() {
      const status = await net.status();
      if (!status.ok) return;
      const exposed = new Set<string>();
      for (const exposure of status.value.exposed) {
        const target = /^unix:(\/tmp\/[^/]+)\/gate\.sock$/.exec(exposure.target);
        const path = target?.[1];
        if (!path) continue;
        const name = basename(path);
        const pid = ownerPid(name);
        if (pid === undefined) continue;
        exposed.add(path);
        const owned = await ownedDirectory(path);
        if (!(owned ? await orphaned(path, pid) : exited(pid))) continue;
        // New owners include the directory's unique suffix, even if the pid has been reused.
        const removed = await net.unexpose(
          exposure.port,
          ownerFor(/-v[23]-/.test(name) ? name : pid),
        );
        if (owned && (removed.ok || removed.error.code === "not_found"))
          await rm(path, { recursive: true, force: true });
      }
      await sweepDirectories(ownerPid, exposed);
    },
  };
}
