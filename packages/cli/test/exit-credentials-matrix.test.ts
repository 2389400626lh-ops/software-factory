import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const root = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const matrix = read("docs/phase-2/exit-credentials.md");

it("points the custody matrix at existing test names and source lines", () => {
  const citations = [...matrix.matchAll(/[`"](packages\/[^:`"]+\.test\.ts):([^`"]+)[`"]/g)];
  expect(citations.length).toBeGreaterThan(0);
  for (const [, file, name] of citations) {
    if (!file || !name) throw Error("incomplete test citation");
    expect(read(file).includes(name), `${file}:${name}`).toBe(true);
  }

  const anchors = [...matrix.matchAll(/\]\(\.\.\/\.\.\/([^#\s)]+)#L(\d+)\)/g)];
  // Inline links and reference definitions use different Markdown delimiters.
  const definitions = matrix.matchAll(/^\[[a-z-]+\]: \.\.\/\.\.\/([^#\s]+)#L(\d+)/gm);
  for (const [, file, line] of [...anchors, ...definitions]) {
    if (!file || !line) throw Error("incomplete line reference");
    const text = read(file).split("\n")[Number(line) - 1]?.trim() ?? "";
    expect(text.length > 0 && !/^[{}()[\];,]+$/.test(text), `${file}:${line}`).toBe(true);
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
