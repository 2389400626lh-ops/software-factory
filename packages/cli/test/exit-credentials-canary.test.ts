// Synthetic credential representations for the custody matrix's scan.
import { expect, it } from "vitest";
import {
  canary,
  guardSpellings,
  matches,
  webhookKeySpellings,
} from "../../redteam/test/exit-credentials-canary.ts";

it("finds raw, JSON, ASCII and slash-escaped credential spellings", () => {
  const value = canary("scanner");
  const secrets = new Map([["canary", value]]);
  const known = guardSpellings(value);
  expect(known).toHaveLength(4);
  for (const form of known) expect(matches(form, secrets)).toEqual(["canary"]);
  for (const form of known.slice(1)) {
    expect(matches(form.replace("/", "\\/"), secrets)).toEqual(["canary"]);
  }
  expect(
    matches("test-token-scanner\\/ascii", new Map([["ascii", "test-token-scanner/ascii"]])),
  ).toEqual(["ascii"]);
  expect(matches("clean", secrets)).toEqual([]);
});

it("finds a webhook signing key in stored Standard Webhooks, base64 and hex forms", () => {
  const key = Buffer.from(canary("webhook-scanner"));
  const secrets = new Map(webhookKeySpellings(key));
  const base64 = key.toString("base64");
  const hex = key.toString("hex");
  for (const [value, name] of [
    [key.toString(), "signing key"],
    [base64, "base64 signing key"],
    [`whsec_${base64}`, "Standard Webhooks signing key"],
    [hex, "hex signing key"],
    [hex.toUpperCase(), "uppercase hex signing key"],
  ] as const) {
    expect(matches(JSON.stringify({ diagnostic: value }), secrets)).toContain(name);
  }
});
