/**
 * A lease renewal says what it did (P2-F27): `renewed` with the deadline now in force, which the
 * coordinator counts in the time an assignment has left; `no_token` for a lease no token was
 * registered under yet, which a handover may pass; and `ended` for one nothing revives.
 */
import { describe, expect, it } from "vitest";
import { createRunRegistry } from "../src/index.ts";

const lease = (expiresAt: number) => ({ id: "r:implement:1:g1e1", startedAt: 100, expiresAt });

describe("renewLease", () => {
  it("answers no_token for a lease no token was registered under, distinct from an ended one", () => {
    const runs = createRunRegistry();
    expect(runs.renewLease("r", "r:implement:1:g1e1", 160, 101)).toEqual({ status: "no_token" });
    // Another lease of the run has a token; this one still has none.
    runs.register({ runId: "r", jti: "j1", exp: 150, lease: { ...lease(160), id: "other" } });
    expect(runs.renewLease("r", "r:implement:1:g1e1", 160, 101)).toEqual({ status: "no_token" });
    // Revoked before any token: ended, never no_token.
    runs.revokeLease("r", "r:implement:1:g1e1");
    expect(runs.renewLease("r", "r:implement:1:g1e1", 160, 101)).toEqual({ status: "ended" });
  });

  it("answers renewed with the deadline in force: later only, and within the cap", () => {
    const runs = createRunRegistry();
    runs.register({ runId: "r", jti: "j1", exp: 150, lease: lease(160) });
    expect(runs.renewLease("r", "r:implement:1:g1e1", 220, 120)).toEqual({
      status: "renewed",
      expiresAt: 220,
    });
    // An earlier deadline asked for leaves the later one in force, and says so.
    expect(runs.renewLease("r", "r:implement:1:g1e1", 180, 130)).toEqual({
      status: "renewed",
      expiresAt: 220,
    });
    expect(runs.leaseDeadline("r", "r:implement:1:g1e1")).toBe(220);
    // Six hours from its start is the cap without a time limit.
    expect(runs.renewLease("r", "r:implement:1:g1e1", 100 + 7 * 3600, 140)).toEqual({
      status: "renewed",
      expiresAt: 100 + 6 * 3600,
    });
  });

  it("answers ended once the run ended, the lease was revoked or its deadline passed", () => {
    const passed = createRunRegistry();
    passed.register({ runId: "r", jti: "j1", exp: 150, lease: lease(160) });
    expect(passed.renewLease("r", "r:implement:1:g1e1", 200, 160)).toEqual({ status: "ended" });
    expect(passed.renewLease("r", "r:implement:1:g1e1", 150, 151)).toEqual({ status: "ended" });

    const revoked = createRunRegistry();
    revoked.register({ runId: "r", jti: "j1", exp: 150, lease: lease(160) });
    revoked.revokeLease("r", "r:implement:1:g1e1");
    expect(revoked.renewLease("r", "r:implement:1:g1e1", 200, 120)).toEqual({ status: "ended" });

    const ended = createRunRegistry();
    ended.register({ runId: "r", jti: "j1", exp: 150, lease: lease(160) });
    ended.end("r");
    expect(ended.renewLease("r", "r:implement:1:g1e1", 200, 120)).toEqual({ status: "ended" });
    expect(() => ended.renewLease("r", "r:implement:1:g1e1", 1.5, 120)).toThrow(TypeError);
  });
});
