/** ADR-0020 wiring shared by the one-process worker and factory worker. */
import { resolve } from "node:path";
import type { Integrations } from "@agentrail/contracts";
import type { NetClient } from "../../net/src/index.ts";
import { createPreviewPublisher } from "../../workflow/src/worker-preview.ts";

type PreviewNet = Pick<NetClient, "whois" | "expose" | "unexpose" | "status">;

export function wirePreviews(input: {
  mode: "solo" | "team" | "tailnet" | "https";
  /** Value of --preview-ports, an inclusive range such as 7400-7449. */
  previewPorts?: string;
  net?: PreviewNet;
  /** Stable across restarts of this worker. */
  node: string;
  https?: NonNullable<Integrations["web"]>["https"];
  configDir: string;
}) {
  const range = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(input.previewPorts ?? "7400-7449");
  const first = Number(range?.[1]);
  const last = Number(range?.[2] ?? range?.[1]);
  if (!range || first < 1024 || last > 65535 || last < first)
    throw new Error("--preview-ports must be an inclusive range from 1024 to 65535");
  const ports = Array.from({ length: last - first + 1 }, (_, offset) => first + offset);
  if (input.mode === "solo") return createPreviewPublisher({ ports, mode: { kind: "solo" } });
  const { net, https } = input;
  if (input.mode !== "tailnet" || !net) return undefined;
  const owner = `factory-preview:${input.node}`;
  const tls = typeof https === "object" ? "files" : https ? "tailnet-cert" : "none";
  const tlsFiles =
    typeof https === "object"
      ? {
          certFile: resolve(input.configDir, https.cert_file),
          keyFile: resolve(input.configDir, https.key_file),
        }
      : undefined;
  return createPreviewPublisher({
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
        if (!result.ok) return result;
        return { ok: true, value: { url } };
      },
      async unexpose(port) {
        const result = await net.unexpose(port, owner);
        if (!result.ok && result.error.code !== "not_found") throw new Error(result.error.message);
      },
    },
  });
}
