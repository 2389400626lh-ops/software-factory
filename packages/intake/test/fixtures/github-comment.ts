// Synthetic. Shapes from https://docs.github.com/en/webhooks/webhook-events-and-payloads#issue_comment
import { createHmac } from "node:crypto";
import type { InboundDelivery } from "../../src/contract.ts";

export const createdAt = "2026-11-28T14:00:00Z";
export const now = Date.parse(createdAt) + 60_000;
export const sourceId = "github_commands";
export const secret = "test-token-github-signature";
export const user = { login: "alex", id: 42, type: "User" };
export const issue = {
  number: 17,
  title: "Fix checkout",
  body: "Checkout should handle a declined card.",
  html_url: "https://github.example/acme/checkout/issues/17",
  labels: [{ name: "Bug" }],
};
export const comment = {
  id: 1234,
  body: "/factory run Try using a timeout",
  user,
  created_at: createdAt,
  updated_at: createdAt,
  issue_url: "https://api.github.example/repos/acme/checkout/issues/17",
};
export const payload = {
  action: "created",
  repository: { full_name: "Acme/Checkout" },
  issue,
  comment,
  sender: user,
};

export function delivery(value: unknown = payload, key = secret): InboundDelivery {
  const body = new TextEncoder().encode(JSON.stringify(value));
  return {
    sourceId,
    receivedAt: now,
    transport: "webhook",
    body,
    headers: {
      "x-hub-signature-256": `sha256=${createHmac("sha256", key).update(body).digest("hex")}`,
      "x-github-event": "issue_comment",
      "x-github-delivery": "synthetic-webhook-id",
    },
  };
}
