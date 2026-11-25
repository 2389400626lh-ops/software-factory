// The notification click delegate itself (shell/src/bun/notification-click.ts), through bun:ffi
// and the real Objective-C runtime: the class is registered, answers the selector macOS sends on
// a click, and that message reaches the JS handler. What can't run here: a real click, and
// installing it as UNUserNotificationCenter's delegate, which needs an app bundle (outside one,
// `currentNotificationCenter` raises an exception that would end the test process).
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const runs = Boolean(process.versions.bun) && process.platform === "darwin";

describe.skipIf(!runs)("notification click delegate (Bun on macOS)", () => {
  it("routes the click selector to the handler, on the JS thread, every time", async () => {
    // A computed path: Vitest on Node never loads this file, and tsc doesn't follow it.
    const path = join(import.meta.dirname, "..", "shell", "src", "bun", "notification-click.ts");
    const mod = (await import(path)) as {
      createClickDelegate(onClick: () => void): unknown;
      respondsToClick(delegate: unknown): boolean;
      sendClick(delegate: unknown): void;
    };
    let clicks = 0;
    const delegate = mod.createClickDelegate(() => clicks++);
    expect(delegate).toBeTruthy();
    expect(mod.respondsToClick(delegate)).toBe(true);
    mod.sendClick(delegate);
    // Thread-safe callbacks run later on the JS thread, never inside the native call.
    expect(clicks).toBe(0);
    const until = Date.now() + 5000;
    while (clicks === 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
    expect(clicks).toBe(1);

    // A second delegate (the class is registered once) and a new handler.
    let second = 0;
    const again = mod.createClickDelegate(() => second++);
    mod.sendClick(again);
    mod.sendClick(again);
    const until2 = Date.now() + 5000;
    while (second < 2 && Date.now() < until2) await new Promise((r) => setTimeout(r, 5));
    expect(second).toBe(2);
    expect(clicks).toBe(1);
  });
});
