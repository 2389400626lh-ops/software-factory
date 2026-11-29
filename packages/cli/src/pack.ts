import { resolve } from "node:path";
import { addPack, listPacks, verifyPacks } from "@agentrail/config";
import { treeValidator } from "./apply.ts";
import type { Io, Outcome } from "./main.ts";
export type PackArgs = { dir: string } & (
  | { op: "list" | "verify" }
  | { op: "add"; source: string; lockOnly: boolean }
);
export async function packCommand(args: PackArgs, io: Io): Promise<Outcome> {
  const dir = resolve(io.cwd, args.dir);
  if (args.op === "add") {
    const source = /^https?:\/\//.test(args.source) ? args.source : resolve(io.cwd, args.source);
    const added = await addPack(dir, source, treeValidator(io), args.lockOnly);
    if (!added.ok) return { code: 1, stdout: "", stderr: `${added.error}\n` };
    return {
      code: 0,
      stdout:
        (args.lockOnly ? "Pinned " : "Installed ") +
        added.value.name +
        "@" +
        added.value.version +
        "\n",
      stderr: "",
    };
  }
  if (args.op === "verify") {
    const verified = await verifyPacks(dir);
    return verified.ok
      ? { code: 0, stdout: `Verified ${verified.value.packs.length} packs\n`, stderr: "" }
      : { code: 1, stdout: "", stderr: `${verified.error}\n` };
  }
  const listed = await listPacks(dir);
  return listed.ok
    ? {
        code: 0,
        stdout: listed.value.map((p) => `${p.name}@${p.version}\n`).join(""),
        stderr: "",
      }
    : { code: 1, stdout: "", stderr: `${listed.error}\n` };
}
