/**
 * `gitAuthFor`: the Git credential for the host-side fetches goes only to the forge's own
 * origin (P1-R1b TEST-01: "answers for every origin" survived the existing tests).
 */
import type { TokenProvider } from "@agentrail/github";
import { describe, expect, it } from "vitest";
import { gitAuthFor } from "../src/gate.ts";

function counting(): TokenProvider & { calls: number } {
  const provider = {
    calls: 0,
    async getToken() {
      provider.calls++;
      return { ok: true as const, value: "test-token-f1-git" };
    },
  };
  return provider;
}

describe("gitAuthFor", () => {
  const signal = AbortSignal.timeout(5_000);

  it("answers for the forge's origin only, without asking for a token otherwise", async () => {
    const tokens = counting();
    const auth = gitAuthFor(tokens, "https://github.com");
    for (const other of [
      "https://github.com.evil.test/acme/widgets.git",
      "http://github.com/acme/widgets.git",
      "https://github.com:8443/acme/widgets.git",
      "https://api.github.com/acme/widgets.git",
      "https://evil.test/github.com/acme/widgets.git",
    ])
      expect(await auth(new URL(other), signal)).toBeUndefined();
    expect(tokens.calls).toBe(0);

    const ok = await auth(new URL("https://github.com:443/acme/widgets.git"), signal);
    expect(ok).toEqual({ authorization: `Basic ${btoa("x-access-token:test-token-f1-git")}` });
    expect(tokens.calls).toBe(1);
  });

  it("gives nothing when the token can't be had", async () => {
    const auth = gitAuthFor(
      { getToken: async () => ({ ok: false, error: { status: 401, message: "no" } }) },
      "https://ghe.example.test",
    );
    expect(await auth(new URL("https://ghe.example.test/a/b.git"), signal)).toBeUndefined();
  });
});
