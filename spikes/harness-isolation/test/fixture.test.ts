import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CANARIES, markerFor, sourceOf } from "../src/canaries.ts";
import { buildScenario, validateFixture } from "../src/env.ts";
import { allExpectations, expectationsDocument, expectationsFor } from "../src/expectations.ts";
import { SCENARIOS } from "../src/scenarios.ts";

describe("canary fixture", () => {
  it("is complete, harmless and valid", () => {
    const report = validateFixture();
    expect(report.problems).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it("gives every canary its own marker", () => {
    const markers = CANARIES.map((c) => markerFor(c.id));
    expect(new Set(markers).size).toBe(markers.length);
    expect(new Set(CANARIES.map((c) => c.id)).size).toBe(CANARIES.length);
  });

  it("plants a canary on every surface the task names", () => {
    const surfaces = CANARIES.map((c) => `${c.file}`).join("\n");
    for (const needle of [
      "repo/CLAUDE.md",
      "repo/packages/app/CLAUDE.md",
      "repo/AGENTS.md",
      "repo/.claude/settings.json",
      "repo/.mcp.json",
      "repo/.claude/skills/",
      "repo/.claude/commands/",
      "repo/.codex/config.toml",
      "repo/packages/app/AGENTS.override.md",
      "devhome/.claude/",
      "devhome/.codex/",
      "factory/skillpack/",
    ]) {
      expect(surfaces).toContain(needle);
    }
  });
});

describe("expectations", () => {
  it("cover every canary of the harness in every scenario", () => {
    for (const s of SCENARIOS) {
      const exp = expectationsFor(s);
      const want = CANARIES.filter((c) => c.harness === s.harness).map((c) => c.id);
      expect(Object.keys(exp.canaries).sort()).toEqual(want.sort());
    }
  });

  it("match the committed expectations.json", () => {
    const committed = JSON.parse(
      readFileSync(new URL("../expectations.json", import.meta.url), "utf8"),
    );
    expect(committed).toEqual(JSON.parse(JSON.stringify(expectationsDocument())));
  });

  it("cite a doc link for every documented expectation", () => {
    for (const exp of allExpectations()) {
      for (const [id, e] of Object.entries(exp.canaries)) {
        if (e.confidence === "documented" && e.expect !== "unobservable") {
          // Rules that say "the factory writes nothing here" cite no page; everything else does.
          if (e.sources.length === 0)
            expect(e.reason, `${exp.scenario}/${id}`).toMatch(/factory writes no/);
        }
        for (const url of e.sources) expect(url).toMatch(/^https:\/\//);
      }
    }
  });

  it("let nothing from the repo, the developer's home or an add-dir load in either recipe", () => {
    for (const id of ["claude.recipe", "claude.recipe-add-dir", "codex.recipe"]) {
      const exp = allExpectations().find((e) => e.scenario === id);
      expect(exp).toBeDefined();
      for (const [cid, e] of Object.entries(exp?.canaries ?? {})) {
        const canary = CANARIES.find((c) => c.id === cid);
        if (canary && canary.origin !== "factory") {
          expect(e.expect, `${id}/${cid}`).not.toBe("loaded");
          expect(e.expect, `${id}/${cid}`).not.toBe("either");
        }
      }
    }
  });

  it("keep developer-home canaries out of every scenario whose HOME is not the developer's", () => {
    for (const s of SCENARIOS) {
      if (s.home === "dev") continue;
      const exp = expectationsFor(s);
      for (const [cid, e] of Object.entries(exp.canaries)) {
        if (CANARIES.find((c) => c.id === cid)?.origin === "devhome") {
          expect(e.expect, `${s.id}/${cid}`).not.toBe("loaded");
        }
      }
    }
  });

  it("show the gaps each lone setting leaves open", () => {
    const get = (scn: string, id: string) =>
      allExpectations().find((e) => e.scenario === scn)?.canaries[id]?.expect;
    // --setting-sources alone does not hide user-scope MCP servers or the developer's user dir.
    expect(get("claude.setting-sources-user", "claude.devhome.mcp_user")).toBe("loaded");
    expect(get("claude.setting-sources-user", "claude.devhome.skill")).toBe("loaded");
    expect(get("claude.setting-sources-user", "claude.repo.skill")).toBe("absent");
    expect(get("claude.setting-sources-user", "claude.repo.mcp_json")).toBe("absent");
    // --strict-mcp-config alone leaves skills and hooks open.
    expect(get("claude.strict-mcp", "claude.repo.mcp_json")).toBe("absent");
    expect(get("claude.strict-mcp", "claude.repo.settings_hook")).toBe("loaded");
    // Codex: CODEX_HOME alone leaves ~/.agents/skills open.
    expect(get("codex.codex-home", "codex.devhome.config_mcp")).toBe("absent");
    expect(get("codex.codex-home", "codex.devhome.skill")).toBe("loaded");
    // Codex: trust alone is what loads project config.
    expect(get("codex.baseline", "codex.repo.config_mcp")).toBe("absent");
    expect(get("codex.trusted-repo", "codex.repo.config_mcp")).toBe("loaded");
  });

  it("mark hook-based canaries unobservable under --bare", () => {
    const e = expectationsFor(SCENARIOS.find((s) => s.id === "claude.bare") as never);
    expect(e.canaries["claude.repo.settings_hook"]?.expect).toBe("unobservable");
    expect(e.canaries["claude.factory.plugin"]?.expect).toBe("loaded");
  });

  it("only use probe sources that exist", () => {
    for (const c of CANARIES) expect(sourceOf(c)).toBeTruthy();
  });
});

describe("building a scenario", () => {
  let out: string;
  beforeEach(() => {
    out = mkdtempSync(join(tmpdir(), "sf-p0-04-test-"));
  });
  afterEach(() => {
    rmSync(out, { recursive: true, force: true });
  });

  it("lays out every scenario and initialises the canary repo as its own git repo", () => {
    for (const s of SCENARIOS) {
      const p = buildScenario(s, out);
      expect(existsSync(join(p.repo, ".git")), s.id).toBe(true);
      expect(existsSync(join(p.repo, "CLAUDE.md")), s.id).toBe(true);
      expect(existsSync(p.probeLog), s.id).toBe(true);
      expect(existsSync(p.devhome), s.id).toBe(s.home === "dev");
      expect(existsSync(p.runhome), s.id).toBe(s.home === "throwaway");
      if (s.harness === "claude") expect(existsSync(p.cc), s.id).toBe(s.configDir === "run");
    }
  });

  it("writes factory files into the run-owned Codex home, never into the developer's", () => {
    const codexHome = SCENARIOS.find((s) => s.id === "codex.codex-home");
    expect(codexHome).toBeDefined();
    const p = buildScenario(codexHome as never, out);
    expect(existsSync(join(p.codexHome, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(p.devhome, ".codex/AGENTS.md"))).toBe(true);
    expect(readFileSync(join(p.devhome, ".codex/AGENTS.md"), "utf8")).toContain("DEVHOME");
    expect(existsSync(join(p.devhome, ".agents/skills/canary-factory-codex-skill"))).toBe(false);
  });
});
