import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sha256Ref } from "../src/hash.ts";
import { DEFAULT_AGENTS, defaultAgentsFactoryDir, loadAgent, parseAgent } from "../src/index.ts";

const VALID = `---
name: fixer
description: Fixes things.
permissions: workspace_write
tools:
  allow: [Read, "Bash(git diff *)"]
  deny: [WebFetch]
skills:
  - https://example.test/skills.git#skills/tdd@0123456789abcdef0123456789abcdef01234567
max_turns: 12
limits:
  max_cost_usd: 2.5
---

Fix the thing.

Then stop.
`;

let factoryDir: string;
beforeEach(async () => {
  factoryDir = await mkdtemp(join(tmpdir(), "sf-p1-19-agents-"));
  await mkdir(join(factoryDir, "agents"));
});
afterEach(async () => {
  await rm(factoryDir, { recursive: true, force: true });
});

async function put(name: string, text: string | Uint8Array): Promise<void> {
  await writeFile(join(factoryDir, "agents", `${name}.md`), text);
}

async function problems(name: string, text: string) {
  await put(name, text);
  const loaded = await loadAgent(factoryDir, name);
  if (loaded.ok) throw new Error("expected the agent to be refused");
  return loaded.error;
}

describe("loadAgent", () => {
  it("parses the front matter, keeps the instructions and digests the file's bytes", async () => {
    await put("fixer", VALID);
    const loaded = await loadAgent(factoryDir, "fixer");
    if (!loaded.ok) throw new Error(loaded.error.message);
    expect(loaded.value.meta).toEqual({
      name: "fixer",
      description: "Fixes things.",
      permissions: "workspace_write",
      tools: { allow: ["Read", "Bash(git diff *)"], deny: ["WebFetch"] },
      skills: [
        "https://example.test/skills.git#skills/tdd@0123456789abcdef0123456789abcdef01234567",
      ],
      max_turns: 12,
      limits: { max_cost_usd: 2.5 },
    });
    expect(loaded.value.instructions).toBe("Fix the thing.\n\nThen stop.\n");
    expect(loaded.value.digest).toBe(sha256Ref(VALID));
    expect(loaded.value.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it("accepts CRLF line endings and a byte-order mark", async () => {
    await put("fixer", `﻿${VALID.replace(/\n/g, "\r\n")}`);
    const loaded = await loadAgent(factoryDir, "fixer");
    if (!loaded.ok) throw new Error(loaded.error.message);
    expect(loaded.value.meta.name).toBe("fixer");
    expect(loaded.value.instructions).toBe("Fix the thing.\r\n\r\nThen stop.\r\n");
  });

  it("gives the same digest for the same bytes and a new one for any change", async () => {
    const one = parseAgent(new TextEncoder().encode(VALID), { file: "a/fixer.md", name: "fixer" });
    const two = parseAgent(new TextEncoder().encode(VALID), { file: "b/fixer.md", name: "fixer" });
    const edited = parseAgent(new TextEncoder().encode(VALID.replace("stop.", "stop!")), {
      file: "a/fixer.md",
      name: "fixer",
    });
    // Same meaning, different bytes: still a different version of the agent.
    const reformatted = parseAgent(
      new TextEncoder().encode(VALID.replace("max_turns: 12", "max_turns:  12")),
      {
        file: "a/fixer.md",
        name: "fixer",
      },
    );
    if (!one.ok || !two.ok || !edited.ok || !reformatted.ok)
      throw new Error("expected valid agents");
    expect(one.value.digest).toBe(two.value.digest);
    expect(edited.value.digest).not.toBe(one.value.digest);
    expect(reformatted.value.digest).not.toBe(one.value.digest);
    expect(reformatted.value.meta).toEqual(one.value.meta);
  });

  it("refuses names that can't be file names, before touching the file system", async () => {
    for (const name of ["../secrets", "Triage", "a/b", "", "-x"]) {
      const loaded = await loadAgent(factoryDir, name);
      expect(loaded.ok ? undefined : loaded.error.code).toBe("agent_name_invalid");
    }
  });

  it("says when the agent doesn't exist", async () => {
    const loaded = await loadAgent(factoryDir, "ghost");
    if (loaded.ok) throw new Error("expected not found");
    expect(loaded.error.code).toBe("agent_not_found");
    expect(loaded.error.file).toBe(join(factoryDir, "agents", "ghost.md"));
    expect(loaded.error.message).toContain("ghost.md: no agent named ghost");
  });

  it("refuses a file without front matter, or with front matter that never closes", async () => {
    expect((await problems("fixer", "# Just Markdown\n")).code).toBe("agent_front_matter");
    const open = await problems("fixer", "---\nname: fixer\ndescription: x\n\nNo closing line.\n");
    expect(open.code).toBe("agent_front_matter");
    expect(open.message).toContain("fixer.md:1: expected front matter");
  });

  it("reports YAML errors with the line in the file", async () => {
    const error = await problems("fixer", "---\nname: fixer\ndescription: [unclosed\n---\nBody\n");
    expect(error.code).toBe("agent_front_matter");
    expect(error.problems[0]?.message).toMatch(/^YAML: /);
    expect(error.problems[0]?.line).toBeGreaterThanOrEqual(3);
    const duplicate = await problems(
      "fixer",
      "---\nname: fixer\nname: fixer\ndescription: x\n---\nBody\n",
    );
    expect(duplicate.code).toBe("agent_front_matter");
    expect(duplicate.problems[0]?.line).toBe(3);
  });

  it("refuses front matter that is not a mapping", async () => {
    const error = await problems("fixer", "---\n- name: fixer\n---\nBody\n");
    expect(error.code).toBe("agent_front_matter");
    expect(error.message).toContain("must be a YAML mapping");
  });

  it("names the field and line of every schema error", async () => {
    const error = await problems(
      "fixer",
      [
        "---",
        "name: fixer",
        "permissions: admin",
        "colour: blue",
        "tools:",
        "  allow:",
        "    - Read",
        '    - ""',
        "skills:",
        "  - https://example.test/skills.git#skills/tdd@main",
        "max_turns: 0",
        "limits:",
        "  max_minutes: soon",
        "---",
        "Body",
      ].join("\n"),
    );
    expect(error.code).toBe("agent_invalid");
    const byField = Object.fromEntries(error.problems.map((p) => [p.field, p]));
    expect(byField.description?.message).toBe("is required");
    expect(byField.permissions).toMatchObject({
      line: 3,
      message: 'must be one of "read_only", "workspace_write"',
    });
    expect(byField.colour).toMatchObject({ line: 4, message: "is not a known field" });
    expect(byField["tools.allow[1]"]?.line).toBe(8);
    expect(byField["skills[0]"]?.line).toBe(10);
    expect(byField.max_turns?.line).toBe(11);
    expect(byField["limits.max_minutes"]?.line).toBe(13);
    expect(error.message).toContain("fixer.md:4: colour is not a known field");
  });

  it("refuses a name that differs from the file name", async () => {
    const error = await problems("fixer", VALID.replace("name: fixer", "name: helper"));
    expect(error.code).toBe("agent_name_mismatch");
    expect(error.problems).toEqual([
      {
        field: "name",
        line: 2,
        message: 'is "helper" but the file is fixer.md; they must match',
      },
    ]);
  });

  it("refuses an agent without instructions", async () => {
    const error = await problems("fixer", "---\nname: fixer\ndescription: x\n---\n\n   \n");
    expect(error.code).toBe("agent_invalid");
    expect(error.problems[0]).toMatchObject({ field: "instructions", line: 5 });
  });

  it("refuses files that are not UTF-8 or too large", async () => {
    await put("fixer", new Uint8Array([0x2d, 0x2d, 0x2d, 0x0a, 0xff, 0xfe, 0x0a]));
    const binary = await loadAgent(factoryDir, "fixer");
    expect(binary.ok ? undefined : binary.error.code).toBe("agent_unreadable");
    await put("fixer", `${VALID}${"x".repeat(300 * 1024)}`);
    const large = await loadAgent(factoryDir, "fixer");
    expect(large.ok ? undefined : large.error.message).toContain("larger than 256 KiB");
  });
});

describe("the default agents", () => {
  it("are valid, named after their files, and ship in the package", async () => {
    const dir = defaultAgentsFactoryDir();
    expect(dir).toBe(fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, ""));
    for (const name of DEFAULT_AGENTS) {
      const loaded = await loadAgent(dir, name);
      if (!loaded.ok) throw new Error(loaded.error.message);
      expect(loaded.value.meta.name).toBe(name);
      expect(loaded.value.instructions.length).toBeGreaterThan(500);
      expect(loaded.value.digest).toBe(
        sha256Ref(await readFile(join(dir, "agents", `${name}.md`))),
      );
    }
  });

  it("are read-only for triage and plan and write the workspace for implement", async () => {
    const permissions: Record<string, string | undefined> = {};
    for (const name of DEFAULT_AGENTS) {
      const loaded = await loadAgent(defaultAgentsFactoryDir(), name);
      if (loaded.ok) permissions[name] = loaded.value.meta.permissions;
    }
    expect(permissions).toEqual({
      triage: "read_only",
      plan: "read_only",
      implement: "workspace_write",
    });
  });

  it("explain when to ask the requester via .factory-out/question.json", async () => {
    for (const name of DEFAULT_AGENTS) {
      const loaded = await loadAgent(defaultAgentsFactoryDir(), name);
      if (!loaded.ok) throw new Error(loaded.error.message);
      expect(loaded.value.instructions).toContain(".factory-out/question.json");
      expect(loaded.value.instructions).not.toContain("ask tool");
    }
  });
});
