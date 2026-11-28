/** ADR-0020 wiring shared by the one-process worker and factory worker. */
import { rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Integrations } from "@agentrail/contracts";
import type { NetClient } from "../../net/src/index.ts";
import {
  createPreviewPublisher,
  type PreviewPublisher,
} from "../../workflow/src/worker-preview.ts";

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

export function wirePreviews(input: {
  mode: "solo" | "team" | "tailnet" | "https";
  /** Value of --preview-ports, an inclusive range such as 7400-7449. */
  previewPorts?: string;
  net?: PreviewNet;
  /** Stable across restarts of this worker. */
  node: string;
  https?: NonNullable<Integrations["web"]>["https"];
  configDir: string;
}): PreviewWiring | undefined {
  const range = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(input.previewPorts ?? "7400-7449");
  const first = Number(range?.[1]);
  const last = Number(range?.[2] ?? range?.[1]);
  if (!range || first < 1024 || last > 65535 || last < first)
    throw new Error("--preview-ports must be an inclusive range from 1024 to 65535");
  const ports = Array.from({ length: last - first + 1 }, (_, offset) => first + offset);
  if (input.mode === "solo")
    return {
      publish: createPreviewPublisher({ ports, mode: { kind: "solo" } }),
      async reapOrphans() {},
    };
  const { net, https } = input;
  if (input.mode !== "tailnet" || !net) return undefined;
  const ownerFor = (pid: number) => `factory-preview:${input.node}:${pid}`;
  const owner = ownerFor(process.pid);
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
        return { ok: true, value: { url } };
      },
      async unexpose(port) {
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
      for (const exposure of status.value.exposed) {
        const match = /^unix:(\/tmp\/sf-pv-([1-9]\d{0,9})-[A-Za-z0-9]{6}\/gate\.sock)$/.exec(
          exposure.target,
        );
        const path = match?.[1];
        const pid = Number(match?.[2]);
        if (!path || pid > 2_147_483_647 || !exited(pid)) continue;
        // The old process owns the exposure. A port already reused under a different owner
        // cannot be unpublished by this cleanup.
        const removed = await net.unexpose(exposure.port, ownerFor(pid));
        if (removed.ok || removed.error.code === "not_found")
          await rm(dirname(path), { recursive: true, force: true });
      }
    },
  };
}
