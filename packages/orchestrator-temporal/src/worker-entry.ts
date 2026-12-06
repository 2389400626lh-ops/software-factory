import { pathToFileURL } from "node:url";
import { type TemporalVersionRegistry, temporalVersions } from "./replay.ts";
import { frameReader, handleTemporalFrame } from "./rpc.ts";

const [cell, registryPath, ...versions] = process.argv.slice(2);
if (
  process.versions.bun ||
  !cell ||
  !versions.length ||
  Number(process.versions.node.split(".")[0]) < 24
)
  throw new Error("Worker requires Node 24+, a cell and workflow versions");
// Deployment chooses the code at boot. An incoming history can select only an installed pin.
const installed: TemporalVersionRegistry = registryPath
  ? (await import(pathToFileURL(registryPath).href)).workflowVersions
  : temporalVersions(versions);
const registry = new Map(
  versions.map((version) => {
    const check = installed.get(version);
    if (typeof check !== "function")
      throw new Error("Missing implementation for configured workflow version");
    return [version, check] as const;
  }),
);
const receive = frameReader((line) =>
  process.stdout.write(handleTemporalFrame(line, cell, registry)),
);
process.stdin.on("data", (chunk: Buffer) => {
  try {
    receive(chunk);
  } catch {
    process.exit(1);
  }
});
