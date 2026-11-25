import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type LoginItemApi,
  type LoginItemStatus,
  loginItemStatus,
  reconcileLoginItem,
} from "../src/login-item.ts";

function fakeApi(initial: LoginItemStatus, fail?: string) {
  let status = initial;
  const calls: string[] = [];
  const api: LoginItemApi = {
    status: () => status,
    register: () => {
      calls.push("register");
      if (fail) return fail;
      status = "enabled";
      return undefined;
    },
    unregister: () => {
      calls.push("unregister");
      if (fail) return fail;
      status = "not-registered";
      return undefined;
    },
  };
  return { api, calls };
}

describe("reconcileLoginItem", () => {
  it("registers when wanted and not registered, and unregisters when not wanted", () => {
    const on = fakeApi("not-registered");
    expect(reconcileLoginItem(true, on.api)).toEqual({ action: "registered", status: "enabled" });
    const off = fakeApi("enabled");
    expect(reconcileLoginItem(false, off.api)).toEqual({
      action: "unregistered",
      status: "not-registered",
    });
  });

  it("does nothing when macOS already agrees, including an item waiting for approval", () => {
    for (const [wanted, status] of [
      [true, "enabled"],
      [true, "requires-approval"],
      [false, "not-registered"],
      [false, "not-found"],
    ] as const) {
      const f = fakeApi(status);
      expect(reconcileLoginItem(wanted, f.api)).toEqual({ action: "none", status });
      expect(f.calls).toEqual([]);
    }
  });

  it("reports a refusal as a value", () => {
    const f = fakeApi("not-registered", "Operation not permitted");
    expect(reconcileLoginItem(true, f.api)).toEqual({
      action: "failed",
      status: "not-registered",
      error: "Operation not permitted",
    });
  });

  it("maps SMAppServiceStatus", () => {
    expect([0, 1, 2, 3, 9].map(loginItemStatus)).toEqual([
      "not-registered",
      "enabled",
      "requires-approval",
      "not-found",
      "not-registered",
    ]);
  });
});

// Only that the FFI module finds SMAppService: status, register and unregister are not called,
// because they would read or change this Mac's login items, and register needs a signed app.
describe.skipIf(!(process.versions.bun && process.platform === "darwin"))(
  "SMAppService over FFI (Bun on macOS)",
  () => {
    it("loads ServiceManagement and finds the class", async () => {
      const path = join(import.meta.dirname, "..", "shell", "src", "bun", "login-item.ts");
      const mod = (await import(path)) as { smAppServiceClassFound(): boolean };
      expect(mod.smAppServiceClassFound()).toBe(true);
    });
  },
);
