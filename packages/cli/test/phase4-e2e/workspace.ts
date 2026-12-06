import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileFactory, type FactoryDocument, readFactoryDir } from "@agentrail/workflow";
import { agentLoader } from "../../src/agent-loader.ts";
import { runAsync } from "../../src/main.ts";

export const sqlite = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;
const root = new URL("../../../../", import.meta.url);
export const packs = ["perf", "sre", "devops", "pm", "design", "meta"];
export function compile(
  factoryDir: string,
  docs: FactoryDocument[],
  options: Omit<NonNullable<Parameters<typeof compileFactory>[1]>, "loadAgent"> = {},
) {
  return compileFactory(docs, { ...options, loadAgent: agentLoader(factoryDir) });
}
export async function install() {
  const repo = await mkdtemp(join(tmpdir(), "sf-p4-16-"));
  const close = () => rm(repo, { recursive: true, force: true });
  const dir = join(repo, ".factory");
  const read = async (path: string) => {
    const docs = readFactoryDir(path);
    if (!docs.ok) throw Error(JSON.stringify(docs.error));
    const factory = await compile(path, docs.value);
    if (!factory.ok) throw Error(JSON.stringify(factory.error));
    return { factory: factory.value, docs: docs.value };
  };
  try {
    await mkdir(join(dir, "agents"), { recursive: true });
    for (const name of ["perf-frame", "perf-optimize"]) {
      await copyFile(
        new URL("packs/perf/skills/perf/agents/" + name + ".md", root),
        join(dir, "agents", name + ".md"),
      );
    }
    await mkdir(join(dir, "runners"), { recursive: true });
    await copyFile(
      new URL("examples/runners/default.yaml", root),
      join(dir, "runners/default.yaml"),
    );
    const pool = { providers: [{ type: "ssh", isolation: "vm" }], max_concurrent_runs: 6 };
    await writeFile(
      join(dir, "factory.yaml"),
      JSON.stringify({
        apiVersion: "factory/v1beta1",
        kind: "Factory",
        metadata: { name: "fixture" },
        spec: {
          pools: {
            local: {
              providers: [{ type: "docker", isolation: "container" }],
              max_concurrent_runs: 6,
            },
            "office-mac-mini": pool,
          },
          routing: [{ default: "local" }],
          defaults: { runner: "default", harness: "claude-code" },
        },
      }),
    );
    for (const pack of packs) {
      const result = await runAsync(
        ["pack", "add", fileURLToPath(new URL("packs/" + pack, root))],
        { cwd: repo },
      );
      if (result.code !== 0) throw Error(pack + ": " + result.stderr);
    }
    return { repo, dir, close, ...(await read(dir)) };
  } catch (e) {
    await close();
    throw e;
  }
}
