import { describe, expect, it } from "vitest";
import {
  AGENTRAIL_MASCOT_GRID,
  AGENTRAIL_MINI_GRID,
  renderHelpHeader,
  renderPixelArt,
  renderUpCard,
  renderWelcome,
  resolveStyle,
  styleValidateOutput,
} from "../src/brand.ts";

function stripAnsi(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 27 && text[i + 1] === "[") {
      while (i < text.length && text[i] !== "m") i++;
      continue;
    }
    out += text[i];
  }
  return out;
}

function cardBorderWidths(output: string): number[] {
  return output
    .split("\n")
    .map(stripAnsi)
    .filter((line) => line.startsWith("╭") || line.startsWith("│") || line.startsWith("╰"))
    .map((line) => line.length);
}

describe("AgentRail CLI branding", () => {
  it("respects NO_COLOR and TERM=dumb and enables truecolor on capable TTYs", () => {
    expect(resolveStyle({ isTTY: true, env: { NO_COLOR: "1" } }).color).toBe(false);
    expect(resolveStyle({ isTTY: true, env: { TERM: "dumb" } }).color).toBe(false);
    expect(resolveStyle({ isTTY: false, env: {} }).color).toBe(false);

    const tc = resolveStyle({ isTTY: true, env: { COLORTERM: "truecolor" } });
    expect(tc.color).toBe(true);
    expect(tc.truecolor).toBe(true);
    expect(tc.fgAccent).toContain("38;2;152;171;212");

    const basic = resolveStyle({ isTTY: true, env: {} });
    expect(basic.color).toBe(true);
    expect(basic.truecolor).toBe(false);
    expect(basic.fgAccent).toContain("38;5;146");
  });

  it("renders half-block pixel art with exact dimensions and no ANSI when color is off", () => {
    const plain = renderPixelArt(AGENTRAIL_MASCOT_GRID, resolveStyle({ isTTY: false }));
    expect(plain).toHaveLength(AGENTRAIL_MASCOT_GRID.length / 2);
    expect(plain.join("")).not.toContain("\x1b");
    expect(plain.join("")).toMatch(/[█▀▄]/);

    const mini = renderPixelArt(AGENTRAIL_MINI_GRID, resolveStyle({ isTTY: true, env: {} }));
    expect(mini).toHaveLength(AGENTRAIL_MINI_GRID.length / 2);
    expect(mini.join("")).toContain("\x1b[");
  });

  it("keeps card borders aligned in welcome, help header, and up cards (both wide and stacked)", () => {
    for (const columns of [120, 60]) {
      const welcome = renderWelcome("0.2.0", {
        isTTY: true,
        env: { COLORTERM: "truecolor" },
        columns,
      });
      const widths = cardBorderWidths(welcome);
      expect(widths.length).toBeGreaterThan(4);
      expect(new Set(widths).size).toBe(1);
      expect(stripAnsi(welcome)).toContain("AGENTRAIL");
      expect(stripAnsi(welcome)).toContain("factory up --demo");

      const header = renderHelpHeader("0.2.0", { isTTY: true, env: {}, columns });
      const headerWidths = cardBorderWidths(header);
      expect(headerWidths.length).toBeGreaterThan(3);
      expect(new Set(headerWidths).size).toBe(1);

      const upCard = renderUpCard(
        {
          version: "0.2.0",
          url: "http://127.0.0.1:7347",
          store: "in memory (demo data; discarded on exit)",
          webApp: "/repo/apps/web/dist",
        },
        { isTTY: true, env: { COLORTERM: "truecolor" }, columns },
      );
      const upWidths = cardBorderWidths(upCard);
      expect(upWidths.length).toBeGreaterThan(4);
      expect(new Set(upWidths).size).toBe(1);
      expect(stripAnsi(upCard)).toContain("http://127.0.0.1:7347");
    }
  });

  it("styles validate verdicts on TTY and leaves non-TTY text untouched", () => {
    const okText = "factory validate: ok. 0 errors, 0 warnings in 14 files.\n";
    expect(styleValidateOutput(okText, true, { isTTY: false })).toBe(okText);
    const styled = styleValidateOutput(okText, true, { isTTY: true, env: {} });
    expect(styled).toContain("✓");
    expect(stripAnsi(styled)).toContain(okText.trim());
  });
});
