import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { detectRunnerPlatform, RunnerSetupInstructions } from "../src/hosted/LocalRunnerSetup.tsx";

const commands = {
  unix: "test-unix-command",
  windows: "test-windows-command",
  npx: "test-npx-command",
  docker: "test-container-command",
  macAppUrl:
    "agentrail://connect-runner?url=https%3A%2F%2Fhost.example.test&token=sfe_test-enrollment-token",
};

it("defaults to the visitor's desktop OS and offers npx for an unknown OS", () => {
  expect(detectRunnerPlatform({ platform: "Win32", userAgent: "" })).toEqual({
    tab: "windows",
    mac: false,
  });
  expect(detectRunnerPlatform({ platform: "MacIntel", userAgent: "" })).toEqual({
    tab: "unix",
    mac: true,
  });
  expect(detectRunnerPlatform({ platform: "", userAgent: "X11; Linux x86_64" })).toEqual({
    tab: "unix",
    mac: false,
  });
  expect(detectRunnerPlatform({ platform: "Linux armv8l", userAgent: "Android" })).toEqual({
    tab: "npx",
    mac: false,
  });
});

it("shows exactly one copyable command as the selected tab changes", () => {
  const tabs = ["unix", "windows", "npx", "docker"] as const;
  for (const tab of tabs) {
    const markup = renderToStaticMarkup(
      createElement(RunnerSetupInstructions, {
        commands,
        tab,
        onTabChange: () => {},
        mac: tab === "unix",
      }),
    );
    expect(markup).toContain(`value="${commands[tab]}"`);
    expect(markup.match(/aria-label="Copy"/g)).toHaveLength(1);
    for (const other of tabs.filter((key) => key !== tab))
      expect(markup).not.toContain(commands[other]);
    expect(markup).not.toMatch(/git clone|--repo-dir/);
    expect(markup).toContain("10 minutes");
    expect(markup.includes("Open in Agentrail Mac App")).toBe(tab === "unix");
  }
});
