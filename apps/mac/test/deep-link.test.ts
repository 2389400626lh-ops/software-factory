import { describe, expect, it } from "vitest";
import { dispatchDeepLink, parseDeepLink, runLink } from "../src/deep-link.ts";
import { runnerEnrollment } from "../src/runner-enrollment.ts";

const token = "sfe_test-enrollment-token";
const connect = (origin: string, value = token, scheme = "agentrail") =>
  `${scheme}://connect-runner?url=${encodeURIComponent(origin)}&token=${encodeURIComponent(value)}`;

describe("runner enrollment links", () => {
  it("accepts HTTPS and literal loopback origins under the app's configured scheme", () => {
    for (const origin of [
      "https://host.example.test",
      "http://localhost:3000",
      "http://127.0.0.1",
      "http://[::1]:3000",
    ]) {
      expect(parseDeepLink(connect(origin))).toEqual({ kind: "connect-runner", origin, token });
    }
    const origin = "https://host.example.test";
    expect(parseDeepLink(connect(origin, token, "agentrail-dev"), "agentrail-dev")).toEqual({
      kind: "connect-runner",
      origin,
      token,
    });
    expect(parseDeepLink(connect(origin, token, "agentrail-dev"))).toBeNull();
  });

  it("rejects invalid origins, tokens and ambiguous links", () => {
    for (const origin of [
      "http://evil.test",
      "javascript:alert(1)",
      "http://127.1",
      "http://localhost.evil.test",
      "https://alice@host.example.test",
      "https://@host.example.test",
      "https://host.example.test/path/..",
      "https://host.example.test?",
      "https://host.example.test#",
      "https://host.example.test\\foo",
    ])
      expect(parseDeepLink(connect(origin)), origin).toBeNull();
    for (const invalid of [
      "",
      "sfe_short",
      "sfr_test-enrollment-token",
      `${token} `,
      `${token}\n`,
      `sfe_${"a".repeat(129)}`,
    ]) {
      expect(parseDeepLink(connect("https://host.example.test", invalid))).toBeNull();
    }
    const link = connect("https://host.example.test");
    expect(parseDeepLink(`${link}&token=${token}`)).toBeNull();
    expect(parseDeepLink(`${link}#fragment`)).toBeNull();
    expect(parseDeepLink(link.replace("//connect-runner", "//user@connect-runner"))).toBeNull();
  });

  it("dispatches the resolved binary and separate enrollment and service arguments after consent", async () => {
    const commands: Array<[string, string[]]> = [];
    const origin = "https://host.example.test";
    const approved: string[] = [];
    const handlers = {
      openPath: (path: string) => {
        throw new Error(`Unexpected navigation: ${path}`);
      },
      confirmRunner: async (host: string) => {
        approved.push(host);
        return true;
      },
      enrollRunner: runnerEnrollment(["/test/factory", "--test-prefix"], async (file, args) => {
        commands.push([file, args]);
      }),
    };
    await dispatchDeepLink(connect("http://evil.test"), "agentrail", handlers);
    await dispatchDeepLink(connect(origin), "agentrail", {
      ...handlers,
      confirmRunner: async () => false,
    });
    expect(commands).toEqual([]);
    await dispatchDeepLink(connect(origin), "agentrail", handlers);
    expect(approved).toEqual([origin]);
    expect(commands).toEqual([
      ["/test/factory", ["--test-prefix", "runner", "enroll", "--url", origin, "--token", token]],
      ["/test/factory", ["--test-prefix", "runner", "service", "install"]],
    ]);
  });

  it("skips service installation if enrollment fails", async () => {
    const commands: string[][] = [];
    const enroll = runnerEnrollment(["factory"], async (_file, args) => {
      commands.push(args);
      throw new Error("Enrollment failed");
    });
    await expect(enroll("https://host.example.test", token)).rejects.toThrow("Enrollment failed");
    expect(commands).toHaveLength(1);
  });
});

describe("parseDeepLink", () => {
  it("opens a run", () => {
    expect(parseDeepLink("agentrail://runs/r_demo917")).toEqual({
      kind: "run",
      runId: "r_demo917",
      path: "/runs/r_demo917",
    });
  });

  it("accepts the path forms and a known tab", () => {
    expect(parseDeepLink("agentrail:///runs/r_1?tab=gates")).toMatchObject({
      path: "/runs/r_1?tab=gates",
    });
    expect(parseDeepLink("agentrail:runs/r_1")).toMatchObject({ path: "/runs/r_1" });
    expect(parseDeepLink("agentrail://runs/r_1/")).toMatchObject({ path: "/runs/r_1" });
  });

  it("drops an unknown tab", () => {
    expect(parseDeepLink("agentrail://runs/r_1?tab=evil")).toMatchObject({ path: "/runs/r_1" });
  });

  it("opens the inbox for the bare scheme and for inbox", () => {
    expect(parseDeepLink("agentrail://")).toEqual({ kind: "inbox", path: "/" });
    expect(parseDeepLink("agentrail://inbox")).toEqual({ kind: "inbox", path: "/" });
  });

  it("refuses anything else", () => {
    for (const link of [
      "https://runs/r_1",
      "factory://runs/r_1",
      "agentrail://runs/../../etc",
      "agentrail://runs/r_1/approve",
      "agentrail://runs/x_1",
      "agentrail://runs/r_%2F..",
      `agentrail://runs/r_${"a".repeat(41)}`,
      "agentrail://approve/r_1",
      "not a url",
    ])
      expect(parseDeepLink(link), link).toBeNull();
  });

  it("honours another scheme (a dev build)", () => {
    expect(parseDeepLink("agentrail-dev://runs/r_1", "agentrail-dev")).toMatchObject({
      path: "/runs/r_1",
    });
    expect(parseDeepLink("agentrail://runs/r_1", "agentrail-dev")).toBeNull();
  });

  it("round-trips runLink", () => {
    expect(parseDeepLink(runLink("r_abc"))).toMatchObject({ path: "/runs/r_abc" });
    expect(() => runLink("nope")).toThrow();
  });
});
