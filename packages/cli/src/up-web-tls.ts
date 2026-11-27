import { resolve } from "node:path";
import type { Integrations } from "@agentrail/contracts";
import type { NetClient } from "../../net/src/index.ts";
import type { TailnetListenerOptions } from "../../server/src/listeners.ts";

/** The listener and the public origin for browser links and notifications. */
export async function wireWebTls(input: {
  net: TailnetListenerOptions["net"] & Pick<NetClient, "status">;
  stateDir: string;
  port: number;
  https?: NonNullable<Integrations["web"]>["https"];
  /** Directory holding the factory manifest. Absolute PEM paths work too. */
  configDir: string;
}): Promise<{ listener: TailnetListenerOptions; origin: string }> {
  const { net, stateDir, port, https, configDir } = input;
  const status = await net.status();
  const self = status.ok ? status.value.self : undefined;
  if (!self) throw new Error("factory-net isn't on the tailnet: the web app can't be served there");
  const dnsName = self.dnsName.replace(/\.$/, "");
  const hostname = https ? dnsName : dnsName || self.hostName;
  if (!hostname) throw new Error("factory-net has no MagicDNS name for the tailnet web app");

  const protocol = https ? "https" : "http";
  const address = (name: string) => new URL(`${protocol}://${name}:${port}`);
  // TLS uses the certificate's fully qualified MagicDNS name.
  const names = https ? [hostname] : [self.hostName, dnsName].filter(Boolean);
  const listener: TailnetListenerOptions = {
    net,
    stateDir,
    port,
    hosts: [...new Set(names.map((name) => address(name).host))],
    ...(https ? { tls: "tailnet-cert" } : {}),
    ...(typeof https === "object"
      ? {
          tlsFiles: {
            certFile: resolve(configDir, https.cert_file),
            keyFile: resolve(configDir, https.key_file),
          },
        }
      : {}),
  };
  return { listener, origin: address(hostname).origin };
}
