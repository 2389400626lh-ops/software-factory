/**
 * Compiles `factory` into a single executable for the host platform: `dist/factory`.
 * Run with `bun run build` from packages/cli.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const outfile = join(root, "dist", process.platform === "win32" ? "factory.exe" : "factory");
mkdirSync(join(root, "dist"), { recursive: true });

const proc = Bun.spawnSync(
  [
    "bun",
    "build",
    "--compile",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    join(root, "src", "bin.ts"),
    "--outfile",
    outfile,
  ],
  { stdout: "inherit", stderr: "inherit" },
);
if (proc.exitCode !== 0) process.exit(proc.exitCode ?? 1);

// Bun's own ad-hoc "linker-signed" signature is killed on exec (exit 137) on some recent macOS
// builds. Signing again, still ad hoc and with no certificate, fixes it.
if (process.platform === "darwin") {
  const sign = Bun.spawnSync(["codesign", "--force", "--sign", "-", outfile], {
    stdout: "inherit",
    stderr: "inherit",
  });
  if (sign.exitCode !== 0) process.exit(sign.exitCode ?? 1);
}
console.log(`built ${outfile}`);
