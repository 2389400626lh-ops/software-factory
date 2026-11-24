import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CreatedApp, Secret, secret, summarize } from "../src/index.ts";
import { type FakeGitHub, startFakeGitHub } from "../src/testing/index.ts";
import { runFlow } from "./support.ts";

let fake: FakeGitHub;
beforeEach(async () => {
  fake = await startFakeGitHub();
});
afterEach(async () => {
  await fake.close();
});

async function createdWithWebhook(): Promise<{ created: CreatedApp; lines: string[] }> {
  const run = await runFlow(fake, {
    manifest: { webhook: { url: "https://factory.example.com/hook" } },
  });
  if (!run.result.ok) throw new Error(run.result.error.message);
  return { created: run.result.value, lines: run.lines };
}

function secretsOf(created: CreatedApp): string[] {
  const c = created.credentials;
  const values = [c.privateKey.expose(), c.clientSecret.expose(), c.webhookSecret?.expose() ?? ""];
  // Also a distinctive slice of the PEM body, in case a format change splits it.
  const body = c.privateKey.expose().split("\n")[1] ?? "";
  return [...values, body].filter((v) => v.length > 0);
}

describe("redaction", () => {
  it("Secret prints [redacted] through every accidental channel", () => {
    const s = secret("test-token-abc123");
    expect(String(s)).toBe("[redacted]");
    expect(`${s}`).toBe("[redacted]");
    expect(`x${s}`).toBe("x[redacted]");
    expect(JSON.stringify({ s })).toBe('{"s":"[redacted]"}');
    expect(inspect({ s }, { depth: 5 })).not.toContain("abc123");
    expect(Object.keys(s)).toEqual([]);
    expect(JSON.stringify({ ...s })).toBe("{}");
    expect(s.expose()).toBe("test-token-abc123");
    expect(new Error(`failed with ${s}`).message).not.toContain("abc123");
    expect(s).toBeInstanceOf(Secret);
  });

  it("a created app's credentials never appear in JSON, inspect, or printed lines", async () => {
    const { created, lines } = await createdWithWebhook();
    const secrets = secretsOf(created);
    expect(secrets.length).toBe(4);
    const views = [
      JSON.stringify(created),
      JSON.stringify(created, null, 2),
      inspect(created, { depth: Number.POSITIVE_INFINITY, showHidden: true }),
      inspect(summarize(created.credentials), { depth: Number.POSITIVE_INFINITY }),
      String(created.credentials.privateKey),
      lines.join("\n"),
    ];
    for (const view of views) for (const value of secrets) expect(view).not.toContain(value);
    expect(JSON.stringify(created)).toContain('"privateKey":"[redacted]"');
  });

  it("errors never carry the manifest code or state", async () => {
    fake.behaviour.conversionStatus = 404;
    const failed = await runFlow(fake);
    expect(failed.result.ok).toBe(false);
    const code = fake.conversions[0]?.code ?? "";
    const state = fake.formPosts[0]?.state ?? "";
    expect(code).toMatch(/^testcode/);
    const text = `${JSON.stringify(failed.result)}\n${inspect(failed.result, { depth: 10 })}\n${failed.lines.join("\n")}`;
    expect(text).not.toContain(code);
    expect(text).not.toContain(state);

    fake.behaviour.conversionStatus = 201;
    fake.behaviour.redirectState = "tamper";
    const mismatched = await runFlow(fake);
    const page = mismatched.visit?.ok ? mismatched.visit.value.callbackPage : "";
    const state2 = fake.formPosts[1]?.state ?? "";
    expect(`${JSON.stringify(mismatched.result)}${page}`).not.toContain(state2);
  });

  it("a malformed 201 answer is reported without quoting the body", async () => {
    fake.behaviour.conversionBody = {
      id: 1,
      slug: "x",
      client_id: "c",
      client_secret: "test-secret-in-body",
      pem: "nope",
      owner: { login: "o" },
    };
    const run = await runFlow(fake);
    expect(run.result.ok).toBe(false);
    expect(JSON.stringify(run.result)).not.toContain("test-secret-in-body");
  });
});
