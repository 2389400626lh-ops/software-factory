/**
 * The log scanner is what `run.sh` uses both to fail a run that logged a
 * secret and to print diagnostics after a failure. These need no Docker.
 */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { redact, redactedTail, report, scan } from "../scripts/log-scan.ts";

// Shaped like the real things, and obviously fake.
const JWT = `eyJ${"a".repeat(20)}.eyJ${"b".repeat(30)}.${"c".repeat(40)}`;
const REFRESH = `sim_rt_${"0123456789abcdef".repeat(3)}`;
const PEM = "-----BEGIN PRIVATE KEY-----\\nTESTONLYtestonly0000\\n-----END PRIVATE KEY-----";
const SAMPLES: Record<string, string> = {
  jwt: `http.path=/mcp?access_token=${JWT} http.status=401`,
  refresh_token: `{"event":"request","body":"refresh_token=${REFRESH}"}`,
  private_key_pem: `key loaded: ${PEM}`,
  private_jwk: '{"kty":"EC","crv":"P-256","d":"test-only-private-exponent","x":"x","y":"y"}',
  bearer_credential: `authorization: Bearer ${"t".repeat(32)}`,
  session_key: `SESSION_KEY=${"ab".repeat(32)}`,
};

describe("log scan", () => {
  it("finds each kind of secret and names its category, not its text", () => {
    for (const [category, line] of Object.entries(SAMPLES)) {
      const found = scan(`an ordinary line\n${line}\nanother ordinary line`);
      expect(Object.keys(found)).toContain(category);
      expect(JSON.stringify(found)).not.toContain(line);
    }
    const entry = report("sf-p0-08-gateway", `${SAMPLES.jwt}\n${SAMPLES.jwt}\nfine\n`);
    expect(entry).toEqual({ container: "sf-p0-08-gateway", lines: 3, findings: { jwt: 2 } });
    expect(JSON.stringify(entry)).not.toContain(JWT);
  });

  it("finds nothing in the lines the stack logs when it is healthy", () => {
    const healthy = [
      '2026-11-24T13:24:34.683955Z\terror\trequest gateway=default/default listener=agents route=default/mcp http.method=POST http.status=401 protocol=http error="authentication failure: no bearer token found" reason=JwtAuth duration=0ms http.path="/mcp"',
      '2026-11-24T13:24:34.665544Z\tinfo\trequest http.status=200 jwt.sub=run:r_1 protocol=mcp mcp.method.name=tools/call mcp.target=tracker gen_ai.tool.name=read_issue mcp.session.id=M676Pjg/4bE2LVZC796zWbZyZooY9s9KyCd9ory00k9Wwl/1l/VFqavTMJ4j3Vk== duration=2ms http.path="/mcp"',
      '{"ts":"2026-11-24T13:24:34.651Z","service":"tracker","event":"bearer_token","present":true,"accepted":true,"aud":"http://upstream-tracker:59040/mcp","exp":1795526794,"expiresIn":120,"subject":"bot:acme","scopes":["issues:read"]}',
      '{"ts":"2026-11-24T13:24:34.651Z","service":"tracker","event":"tool_call","tool":"read_issue","arguments":{"id":"482"},"subject":"bot:acme","outcome":"ok"}',
      '{"service":"broker","event":"exchange.issued","client_id":"sf-gateway","run_id":"r_1","scopes":["issues:read"],"expires_in":120}',
    ].join("\n");
    expect(scan(healthy)).toEqual({});
    expect(redact(healthy)).toBe(healthy);
  });

  it("redacts every secret in a line and keeps the rest readable", () => {
    for (const [category, line] of Object.entries(SAMPLES)) {
      const safe = redact(line);
      expect(safe).toContain(`[REDACTED ${category}]`);
      expect(scan(safe)).toEqual({});
    }
    const [line] = redactedTail(`first\n${SAMPLES.jwt}`, 1);
    expect(line).toBe("http.path=/mcp?access_token=[REDACTED jwt] http.status=401");
    for (const secret of [JWT, REFRESH, "TESTONLYtestonly0000", "test-only-private-exponent"]) {
      expect(redact(Object.values(SAMPLES).join("\n")).includes(secret)).toBe(false);
    }
  });

  it("keeps a tail short: the last lines only, each cut to a sane width", () => {
    const text = `${Array.from({ length: 50 }, (_, index) => `line ${index}`).join("\n")}\n${"x".repeat(5000)}\n`;
    const tail = redactedTail(text, 3);
    expect(tail).toHaveLength(3);
    expect(tail[0]).toBe("line 48");
    expect(tail[2]?.length).toBeLessThan(700);
  });
});

describe("run.sh only prints container output through the scanner", () => {
  it("has no raw docker log command anywhere, and scans before it prints", async () => {
    const script = await readFile(new URL("../run.sh", import.meta.url), "utf8");
    const code = script
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");
    expect(code).not.toMatch(/docker (compose )?logs/);
    expect(code).toContain("bun scripts/log-scan.ts --diagnostics");
    // The pass/fail scan comes before the step that prints sample log lines.
    const scanAt = code.indexOf("\nbun scripts/log-scan.ts\n");
    const sampleAt = code.indexOf("bun scripts/log-scan.ts --grep");
    expect(scanAt).toBeGreaterThan(0);
    expect(sampleAt).toBeGreaterThan(scanAt);
  });
});
