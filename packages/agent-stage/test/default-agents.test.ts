import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AGENTS_DIR, GENERATED, renderDefaultAgents } from "../scripts/agents.ts";
import { DEFAULT_AGENT_FILES, DEFAULT_AGENTS, parseAgent } from "../src/index.ts";

describe("the embedded default agents", () => {
  it("are current: the generated module is what the script writes (--check)", () => {
    expect(readFileSync(GENERATED, "utf8")).toBe(renderDefaultAgents());
  });

  it("hold every default agent, byte for byte, and each one parses", () => {
    expect(Object.keys(DEFAULT_AGENT_FILES).sort()).toEqual([...DEFAULT_AGENTS].sort());
    for (const name of DEFAULT_AGENTS) {
      const text = DEFAULT_AGENT_FILES[name];
      expect(text).toBe(readFileSync(join(AGENTS_DIR, `${name}.md`), "utf8"));
      const parsed = parseAgent(new TextEncoder().encode(text), { file: `${name}.md`, name });
      expect(parsed.ok).toBe(true);
    }
  });
});
