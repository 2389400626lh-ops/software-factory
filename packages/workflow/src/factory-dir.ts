/**
 * Reads a `.factory/` directory's YAML documents for `compileFactory`. Agents (`agents/*.md`) are
 * not read here: they come through the `loadAgent` dependency (P1-19 writes the loader).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { parse } from "yaml";
import type { FactoryDocument } from "./compile.ts";
import type { Result } from "./contract.ts";

export function readFactoryDir(
  root: string,
): Result<FactoryDocument[], { file: string; message: string }[]> {
  const docs: FactoryDocument[] = [];
  const errors: { file: string; message: string }[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      if (statSync(abs).isDirectory()) {
        if (name !== "agents" && name !== "rubrics") walk(abs);
        continue;
      }
      if (!/\.ya?ml$/i.test(name)) continue;
      const file = `.factory/${relative(root, abs).split(sep).join("/")}`;
      try {
        docs.push({ file, data: parse(readFileSync(abs, "utf8")) });
      } catch (error) {
        errors.push({ file, message: error instanceof Error ? error.message : String(error) });
      }
    }
  };
  walk(root);
  return errors.length > 0 ? { ok: false, error: errors } : { ok: true, value: docs };
}
