import { createHmac, generateKeyPairSync, verify } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  appTokenProvider,
  createGitHubClient,
  parsePullRequestEvent,
  redact,
  staticToken,
  verifyWebhookSignature,
} from "../src/index.ts";
import { createFakeGitHub } from "../src/testing/index.ts";
import { base, fixture, head, slug, unwrap } from "./fixtures.ts";

describe("REST and authentication", () => {
  let fake: Awaited<ReturnType<typeof createFakeGitHub>>;
  afterEach(async () => {
    await fake?.close();
  });
  it("honors both rate-limit headers, bounds retries, and redacts credentials", async () => {
    fake = await createFakeGitHub({ repos: [fixture().repo], basePath: "/api/v3" });
    const token = "test-token-read",
      path = `/repos/${slug}/pulls/7`;
    const client = createGitHubClient({
      ...fake,
      tokenProvider: staticToken(token),
      maxRetries: 2,
    });
    fake.inject({
      path,
      status: 403,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" },
    });
    fake.inject({ path, status: 429, headers: { "retry-after": "0" } });
    expect((await client.request(path.slice(1), Boolean)).ok).toBe(true);
    expect(fake.requests.length).toBe(3);
    fake.inject({
      path,
      status: 403,
      message: `secondary rate limit for ${token}`,
      headers: { "retry-after": "0" },
      times: 3,
    });
    expect(await client.request(path.slice(1), Boolean)).toEqual({
      ok: false,
      error: { status: 403, message: "secondary rate limit for [redacted]" },
    });
    fake.inject({ path, status: 500, times: 3 });
    expect(await client.request(path.slice(1), Boolean)).toMatchObject({
      ok: false,
      error: { status: 500 },
    });
    expect(fake.requests).toHaveLength(9);
    expect(
      fake.requests.every((r) => r.userAgent === "agentrail-software-factory" && r.authenticated),
    ).toBe(true);
    expect(redact("Bearer test-token-xyz github_pat_example")).not.toContain("example");
    expect(JSON.stringify(fake.requests)).not.toContain(token);
    expect((await client.request("unused", Boolean, { method: "POST" })).ok).toBe(false);
  });
  it("interrupts rate waits at the overall request timeout", async () => {
    fake = await createFakeGitHub();
    // A 30 s Retry-After against a 1 s overall budget: the wait is cut off and never retried.
    // The budget is generous so a loaded machine still delivers the first request.
    fake.inject({ path: "/wait", status: 429, headers: { "retry-after": "30" } });
    const client = createGitHubClient({
      ...fake,
      timeoutMs: 1000,
      tokenProvider: staticToken("test-token-read"),
    });
    const started = Date.now();
    expect((await client.request("wait", Boolean)).ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(fake.requests).toHaveLength(1);
  });
  for (const format of ["pkcs1", "pkcs8"] as const)
    it(`signs and caches installation credentials with ${format}`, async () => {
      fake = await createFakeGitHub();
      const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const initial = Date.now();
      let now = initial,
        verified = 0;
      const provider = appTokenProvider({
        ...fake,
        appId: "12",
        installationId: 34,
        privateKeyPem: keys.privateKey.export({ type: format, format: "pem" }).toString(),
        now: () => now,
        fetch: async (url, init) => {
          const jwt = new Headers(init?.headers).get("Authorization")?.slice(7) ?? "",
            [h, p, s] = jwt.split(".");
          if (!h || !p || !s) throw Error();
          const claims = JSON.parse(Buffer.from(p, "base64url").toString());
          if (
            claims.iss === "12" &&
            claims.iat === Math.floor(now / 1000) - 60 &&
            claims.exp === Math.floor(now / 1000) + 540 &&
            verify(
              "RSA-SHA256",
              Buffer.from(`${h}.${p}`),
              keys.publicKey,
              Buffer.from(s, "base64url"),
            )
          )
            verified++;
          return fetch(url, init);
        },
      });
      const signal = new AbortController().signal;
      expect(unwrap(await provider.getToken(signal))).toBe("test-token-installation-1");
      expect(unwrap(await provider.getToken(signal))).toBe("test-token-installation-1");
      if (!provider.getTokenWithExpiry) throw Error("Installation expiry unavailable");
      const cached = unwrap(await provider.getTokenWithExpiry(signal));
      expect(cached.token).toBe("test-token-installation-1");
      expect(cached.expiresAt).toBeGreaterThanOrEqual(initial + 3_600_000);
      now = initial + 3590_000;
      expect(unwrap(await provider.getToken(signal))).toBe("test-token-installation-2");
      expect(verified).toBe(2);
    });
});
it("verifies exact webhook bytes and parses only a valid PR delivery", () => {
  const raw = JSON.stringify({
    action: "synchronize",
    number: 7,
    repository: { full_name: slug },
    installation: { id: 23 },
    pull_request: {
      number: 7,
      head: { sha: head },
      base: { sha: base },
      user: { type: "Bot", login: "worker" },
      labels: [{ name: "verify" }],
    },
  });
  const secret = "test-token-hook",
    sig = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
  expect(verifyWebhookSignature(raw, sig, secret)).toBe(true);
  for (const bad of [sig.slice(0, -1), null, `sha1=${sig.slice(7)}`])
    expect(verifyWebhookSignature(raw, bad, secret)).toBe(false);
  expect(verifyWebhookSignature(`${raw} `, sig, secret)).toBe(false);
  expect(unwrap(parsePullRequestEvent("pull_request", raw))).toMatchObject({
    number: 7,
    slug,
    headSha: head,
    baseSha: base,
    author: { kind: "bot" },
    labels: ["verify"],
    installationId: 23,
  });
  expect(parsePullRequestEvent("issues", raw).ok).toBe(false);
  expect(parsePullRequestEvent("pull_request", "{}").ok).toBe(false);
});

it("blocks pagination outside the configured API origin before sending credentials", async () => {
  let requests = 0;
  const client = createGitHubClient({
    baseUrl: "http://127.0.0.1:1/api/v3",
    tokenProvider: staticToken("test-token-read"),
    fetch: async () => {
      requests++;
      return new Response("[]", {
        headers: { link: '<http://127.0.0.1:2/api/v3/rows?page=2>; rel="next"' },
      });
    },
  });
  expect((await client.pages("rows", () => [])).ok).toBe(false);
  expect(requests).toBe(1);
});

it("rejects redirects on authenticated transport and retries a dropped read", async () => {
  const modes: RequestInit["redirect"][] = [];
  const client = createGitHubClient({
    tokenProvider: staticToken("test-token-read"),
    maxRetryDelayMs: 0,
    fetch: async (_url, init) => {
      modes.push(init.redirect);
      if (modes.length === 1) throw Error("connection reset");
      return Response.json(42);
    },
  });
  expect(unwrap(await client.request("data", Number))).toBe(42);
  expect(modes).toEqual(["error", "error"]);
});
