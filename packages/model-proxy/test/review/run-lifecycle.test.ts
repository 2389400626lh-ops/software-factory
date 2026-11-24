import { expect, it } from "vitest";
import { createModelProxy } from "../../src/proxy.ts";
import { RunRegistry } from "../../src/registry.ts";
import type { RunGrant } from "../../src/types.ts";

const grant: RunGrant = {
  runId: "review",
  providers: ["openai"],
  models: ["test-model"],
  budget: { maxTokens: 100 },
  expiresAt: 100,
};

// REVIEW P0-14b: MP-01
it.skip("checks run liveness at budget reservation before dispatch", async () => {
  const registry = new RunRegistry({ now: () => 1 });
  await registry.issue(grant);
  registry.revoke(grant.runId);
  expect(registry.reserve(grant.runId, "test-model", 1, 1).ok).toBe(false);
});

// REVIEW P0-14b: MP-02
it.skip("issues at most one model credential across concurrent coordinator retries", async () => {
  const registry = new RunRegistry({ now: () => 1 });
  const results = await Promise.allSettled([registry.issue(grant), registry.issue(grant)]);
  expect(results.filter((entry) => entry.status === "fulfilled").length).toBe(1);
});

// REVIEW P0-14b: MP-03
it.skip("accounts for billable output when a successful response omits usage", async () => {
  const registry = new RunRegistry({ now: () => 1 });
  const token = await registry.issue(grant);
  const handler = createModelProxy({
    registry,
    upstreams: { openai: { baseUrl: "https://provider.test", apiKey: "test-token-provider" } },
    fetch: (async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json({ choices: [{ message: { content: "Hello!" } }] })) as typeof fetch,
  });
  const response = await handler(
    new Request("https://proxy.test/openai/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: "test-model", max_tokens: 5, messages: [] }),
    }),
  );
  expect(response.status).toBe(200);
  expect(registry.summary(grant.runId)?.tokens).toBeGreaterThan(0);
});
