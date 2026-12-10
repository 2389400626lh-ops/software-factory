/** Fails if any Pro file listed in affectui.lock.json lacks the license notice or was edited without being re-locked. */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PRO_NOTICE_MARKER } from "./affectui-notice.ts";

type LockEntry = { tier: "free" | "pro"; files: { path: string; sha256: string }[] };
const root = join(dirname(new URL(import.meta.url).pathname), "..");
const lock = JSON.parse(await readFile(join(root, "affectui.lock.json"), "utf8")) as Record<
  string,
  LockEntry
>;

const problems: string[] = [];
let pro = 0;
for (const [slug, entry] of Object.entries(lock)) {
  if (entry.tier !== "pro") continue;
  for (const file of entry.files) {
    pro++;
    const content = await readFile(join(root, file.path), "utf8").catch(() => undefined);
    if (content === undefined) {
      problems.push(`${slug}: missing ${file.path}`);
      continue;
    }
    if (!content.slice(0, 600).includes(PRO_NOTICE_MARKER))
      problems.push(`${slug}: ${file.path} lacks the affectUI Pro notice at the top`);
    const actualSha = createHash("sha256").update(content).digest("hex");
    if (actualSha !== file.sha256)
      problems.push(
        `${slug}: ${file.path} sha256 mismatch (expected ${file.sha256}, got ${actualSha}); re-lock with affectui-pull.ts`,
      );
  }
}
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`affectUI: ${pro} Pro files carry the license notice and match affectui.lock.json`);
