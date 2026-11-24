/**
 * Writes the generated types to `src/generated/`.
 *
 *   bun run gen           regenerate
 *   bun run gen --check   exit 1 if the committed files are out of date
 *
 * Runs on Bun and on Node 24 (`node scripts/gen.ts`).
 */

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadSchemas } from "../src/schemas.ts";
import { generateTypes } from "./generate-types.ts";

const outDir = fileURLToPath(new URL("../src/generated/", import.meta.url));
const check = process.argv.includes("--check");
const files = generateTypes(loadSchemas());
const expected = new Map(files.map((file) => [file.name, file.content]));

mkdirSync(outDir, { recursive: true });
const existing = readdirSync(outDir).filter((name) => name.endsWith(".ts"));
const stale = [
  ...files
    .filter((file) => {
      try {
        return readFileSync(`${outDir}${file.name}`, "utf8") !== file.content;
      } catch {
        return true;
      }
    })
    .map((file) => file.name),
  ...existing.filter((name) => !expected.has(name)),
];

if (check) {
  if (stale.length > 0) {
    console.error(`Generated types are out of date: ${stale.join(", ")}. Run \`bun run gen\`.`);
    process.exit(1);
  }
  console.log(`Generated types are up to date (${files.length} files).`);
} else {
  for (const name of existing.filter((file) => !expected.has(file))) {
    rmSync(`${outDir}${name}`);
  }
  for (const file of files) {
    writeFileSync(`${outDir}${file.name}`, file.content);
  }
  console.log(`Wrote ${files.length} files to src/generated/ (${stale.length} changed).`);
}
