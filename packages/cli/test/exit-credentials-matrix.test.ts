import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

const root = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const matrixFile = new URL("docs/phase-2/exit-credentials.md", root);
const matrix = readFileSync(matrixFile, "utf8");

it("points the custody matrix at existing files, exact test names and source fragments", () => {
  const links = matrix.matchAll(/(?:\]\(|^\[[a-z-]+\]: )((?:\.\.\/)+[^#\s)]+)/gm);
  for (const [, target] of links) {
    if (!target) throw Error("incomplete file link");
    expect(existsSync(new URL(target, matrixFile)), `missing citation file ${target}`).toBe(true);
  }

  const citations = [...matrix.matchAll(/[`"](packages\/[^:`"]+\.test\.ts):([^`"]+)[`"]/g)];
  expect(citations.length).toBeGreaterThan(0);
  for (const [, file, name] of citations) {
    if (!file || !name) throw Error("incomplete test citation");
    const source = read(file);
    expect(
      ["'", '"', "`"].some((quote) => source.includes(`${quote}${name}${quote}`)),
      `${file}:${name}`,
    ).toBe(true);
  }

  const definitions = matrix.matchAll(/^\[[a-z-]+\]: \.\.\/\.\.\/(\S+)(?: "([^"\n]+)")?$/gm);
  for (const [, file, title] of definitions) {
    if (!file) throw Error("incomplete reference definition");
    if (file.endsWith(".test.ts")) {
      expect(title?.startsWith(`${file}:`), `missing test citation for ${file}`).toBe(true);
      continue;
    }
    const fragment = title?.match(/^Source: (.+)$/)?.[1];
    if (!fragment?.trim()) throw Error(`missing source fragment for ${file}`);
    expect(read(file).includes(fragment), `${file}: ${fragment}`).toBe(true);
  }
});

it("records the credential guard boundaries with their regression evidence", () => {
  const readme = read("packages/redteam/README.md").split("## Phase 2 exit: credentials")[1];
  expect(readme).toBeDefined();
  expect(matrix + readme).not.toMatch(/fix in progress[^\n]*(?:P2-F84|structured outputs|whsec_)/i);
  expect(matrix).toContain(
    "executor.test.ts:stores the corrected task list after asking the agent to remove decoded credentials",
  );
  expect(matrix).toContain(
    `exit-credentials.test.ts:asks for correction for each credential spelling in \${format}`,
  );
  expect(matrix).toContain(
    "units.test.ts:detects a Standard Webhooks signing secret by its base64 shape",
  );
  expect(matrix).toContain(
    "gate.test.ts:reports a remote HTTP judge proxy as a configuration error before any request",
  );
});

it("identifies inferred sandbox exclusions for integrations absent from the Docker fixture", () => {
  for (const credential of [
    "Slack app and bot bearers",
    "Linear API key and inbound signing secrets",
  ]) {
    const row = matrix.split("\n").find((line) => line.startsWith(`| ${credential}`));
    const sandbox = row?.split("|")[3];
    expect(sandbox?.trim()).toMatch(/^Not reachable.*\[worker claim\].*Inferred/);
  }
});
