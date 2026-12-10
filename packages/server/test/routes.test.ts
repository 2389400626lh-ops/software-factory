import type {
  ApiError,
  HealthResponse,
  InboxResponse,
  LedgerEntry,
  LedgerResponse,
  MeResponse,
  RunActionRequest,
  RunActionResponse,
  RunDetailResponse,
  RunsResponse,
} from "@agentrail/contracts";
import { API_ROUTES, validate } from "@agentrail/contracts";
import { projectLedger } from "@agentrail/ledger";
import { describe, expect, it, vi } from "vitest";
import { readLimited } from "../src/app.ts";
import { HEAD_HEADER, isTimestamp } from "../src/index.ts";
import { demoApp, demoEvents, demoLive, ORIGIN, OWNER } from "./helpers.ts";

const route = (template: string, id: string) => template.replace(":id", id);

async function json<T>(response: Response): Promise<T> {
  expect(response.headers.get("content-type")).toMatch(/^application\/json/);
  return (await response.json()) as T;
}

describe("GET routes", () => {
  it("health", async () => {
    const { request } = demoApp();
    const res = await request(API_ROUTES.health);
    expect(res.status).toBe(200);
    expect(await json<HealthResponse>(res)).toEqual({
      ok: true,
      version: "0.0.0-test",
      mode: "local",
      capabilities: [],
    });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("healthz: returns JSON health without event-head disclosure", async () => {
    const { request } = demoApp();
    const res = await request("/healthz");
    expect(res.status).toBe(200);
    expect(await json<HealthResponse>(res)).toEqual({
      ok: true,
      version: "0.0.0-test",
      mode: "local",
      capabilities: [],
    });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get(HEAD_HEADER)).toBeNull();
  });

  it("health: says which actions this server handles", async () => {
    const coordinator = {
      submitWorkItem: vi.fn(),
      act: vi.fn(),
      estimate: vi.fn(),
    };
    const actions = vi.fn();
    const both = await demoApp({ coordinator, actions }).request(API_ROUTES.health);
    expect((await json<HealthResponse>(both)).capabilities).toEqual(["verify", "agents"]);
    const agents = await demoApp({ coordinator }).request(API_ROUTES.health);
    expect((await json<HealthResponse>(agents)).capabilities).toEqual(["agents"]);
    const verify = await demoApp({ actions }).request(API_ROUTES.health);
    expect((await json<HealthResponse>(verify)).capabilities).toEqual(["verify"]);
  });

  it("me", async () => {
    const { request } = demoApp();
    const res = await request(API_ROUTES.me);
    expect(res.status).toBe(200);
    expect(await json<MeResponse>(res)).toEqual(OWNER);
  });

  it("runs: newest first, with the event head", async () => {
    const { request } = demoApp();
    const res = await request(API_ROUTES.runs);
    expect(res.status).toBe(200);
    const runs = await json<RunsResponse>(res);
    // The five open runs, then four weeks of resolved history, newest first.
    expect(runs.slice(0, 6).map((r) => r.id)).toEqual([
      "r_demo925",
      "r_demo902",
      "r_demo921",
      "r_demo917",
      "r_demo913",
      "r_demoagent",
    ]);
    expect(runs.at(-1)?.id).toBe("r_demo861");
    const created = runs.map((r) => Date.parse(r.createdAt));
    expect(created).toEqual([...created].sort((a, b) => b - a));
    expect(res.headers.get(HEAD_HEADER)).toBe(demoEvents().at(-1)?.id);
  });

  it("run detail", async () => {
    const { request } = demoApp();
    const res = await request(route(API_ROUTES.run, "r_demo913"));
    expect(res.status).toBe(200);
    const body = await json<RunDetailResponse>(res);
    expect(body.run.id).toBe("r_demo913");
    expect(body.evidence).toHaveLength(2);
    expect(body.events.every((e) => e.stream === "run:r_demo913")).toBe(true);
  });

  it("run detail: 404 with ApiError for an unknown or malformed id", async () => {
    const { request } = demoApp();
    for (const id of ["r_nope", "not-a-run", "r_%2e%2e"]) {
      const res = await request(route(API_ROUTES.run, id));
      expect(res.status).toBe(404);
      const body = await json<ApiError>(res);
      expect(body.ok).toBe(false);
      expect(body.error).toMatch(/unknown run/);
    }
  });

  it("inbox: gate asks and agent approvals", async () => {
    const { request } = demoApp();
    const res = await request(API_ROUTES.inbox);
    expect(res.status).toBe(200);
    const items = await json<InboxResponse>(res);
    expect(items.map((i) => i.kind).sort()).toEqual([
      "approval",
      "approval",
      "blocked",
      "blocked",
      "inconclusive",
    ]);
    expect(items.every((i) => i.mine)).toBe(true);
  });

  it("HEAD answers like GET without a body", async () => {
    const { request } = demoApp();
    const res = await request(API_ROUTES.runs, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
  });

  it("unknown API paths and methods stay JSON", async () => {
    const { request } = demoApp();
    for (const path of ["/api/v0/nope", "/api/v1/runs", "/api", "/api/v0"]) {
      const res = await request(path);
      expect(res.status, path).toBe(404);
      expect((await json<ApiError>(res)).ok).toBe(false);
    }
    const res = await request(API_ROUTES.runs, { method: "DELETE", headers: { origin: ORIGIN } });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, HEAD");
    const get = await request(route(API_ROUTES.runActions, "r_demo913"));
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
  });
});

describe("POST runs/:id/actions", () => {
  const post = (body: unknown, headers: Record<string, string> = {}) => ({
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const path = route(API_ROUTES.runActions, "r_demo917");

  it("501 when this mode has no action handler", async () => {
    const { request } = demoApp();
    const res = await request(path, post({ kind: "rerun_gate" }));
    expect(res.status).toBe(501);
    expect((await json<ApiError>(res)).ok).toBe(false);
  });

  it("202 and the handler sees the parsed request", async () => {
    const actions = vi.fn(async (_id: string, _r: RunActionRequest) => ({ ok: true }) as const);
    const { request } = demoApp({ actions });
    const res = await request(path, post({ kind: "rerun_gate", gate: "protected_paths" }));
    expect(res.status).toBe(202);
    expect(await json<RunActionResponse>(res)).toEqual({ ok: true });
    expect(actions).toHaveBeenCalledWith("r_demo917", {
      kind: "rerun_gate",
      gate: "protected_paths",
    });
  });

  it("passes a handler's refusal through", async () => {
    const actions = async () => ({ ok: false, error: "no such gate", status: 422 }) as const;
    const { request } = demoApp({ actions });
    const res = await request(path, post({ kind: "rerun_gate", gate: "nope" }));
    expect(res.status).toBe(422);
    expect(await json<ApiError>(res)).toEqual({ ok: false, error: "no such gate" });
  });

  it("validates the body", async () => {
    const actions = vi.fn(async () => ({ ok: true }) as const);
    const { request } = demoApp({ actions });
    for (const body of [
      "not json",
      [],
      { kind: "merge" },
      { kind: "rerun_gate", gate: "Bad Name" },
      { kind: "rerun_gate", extra: 1 },
    ]) {
      const res = await request(path, post(body));
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(
      (await request(path, post({ kind: "rerun_gate" }, { "content-type": "text/plain" }))).status,
    ).toBe(415);
    const big = { kind: "rerun_gate", pad: "x".repeat(20_000) };
    expect((await request(path, post(big))).status).toBe(413);
    expect(actions).not.toHaveBeenCalled();
  });

  it("stops reading an oversized body at the limit, with or without a content length", async () => {
    const actions = vi.fn(async () => ({ ok: true }) as const);
    const { request } = demoApp({ actions });
    let pulled = 0;
    const chunk = new TextEncoder().encode(`{"kind":"rerun_gate","pad":"${"x".repeat(4096)}`);
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(chunk);
      },
    });
    const res = await request(path, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: endless,
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(413);
    // 16 KiB is five 4 KiB chunks; a stream read to the end would never finish.
    expect(pulled).toBeLessThan(10);

    const declared = await request(path, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "content-length": String(1024 * 1024),
      },
      body: "{}",
    });
    expect(declared.status).toBe(413);
    expect(actions).not.toHaveBeenCalled();
  });

  it("reads a body that is exactly at the limit", async () => {
    expect(
      await readLimited(new Request("http://x/", { method: "POST", body: "a".repeat(16) }), 16),
    ).toBe("a".repeat(16));
    expect(
      await readLimited(new Request("http://x/", { method: "POST", body: "a".repeat(17) }), 16),
    ).toBeUndefined();
    expect(await readLimited(new Request("http://x/", { method: "POST" }), 16)).toBe("");
  });

  it("404 for an unknown run", async () => {
    const { request } = demoApp({ actions: async () => ({ ok: true }) });
    const res = await request(
      route(API_ROUTES.runActions, "r_unknown"),
      post({ kind: "rerun_gate" }),
    );
    expect(res.status).toBe(404);
  });
});

describe("GET ledger", () => {
  it("serves @agentrail/ledger's projection of the log, sorted by id, with the event head", async () => {
    const { request } = demoApp();
    const res = await request(API_ROUTES.ledger);
    expect(res.status).toBe(200);
    expect(res.headers.get(HEAD_HEADER)).toBe(demoEvents().at(-1)?.id);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await json<LedgerResponse>(res);
    expect(body).toEqual(projectLedger(demoEvents()));
    expect(body.map((e) => e.id)).toEqual([...body.map((e) => e.id)].sort());
    expect(body.length).toBeGreaterThan(25);
    for (const entry of body) {
      const checked = validate("LedgerEntry", entry);
      expect(checked.ok ? [] : checked.errors, entry.id).toEqual([]);
    }
    // The run still verifying has no entry until its pass completes.
    expect(body.some((e) => e.runId === "r_demo925")).toBe(false);
  });

  it("from (inclusive) and to (exclusive) keep entries whose run finished in the window", async () => {
    const { request } = demoApp();
    const all = await json<LedgerResponse>(await request(API_ROUTES.ledger));
    const from = "2026-11-10T00:00:00Z";
    const to = "2026-11-17T00:00:00.000+00:00";
    const res = await request(`${API_ROUTES.ledger}?from=${from}&to=${encodeURIComponent(to)}`);
    expect(res.status).toBe(200);
    const body = await json<LedgerResponse>(res);
    const when = (e: LedgerEntry) => Date.parse(e.finishedAt ?? e.updatedAt);
    const expected = all.filter((e) => when(e) >= Date.parse(from) && when(e) < Date.parse(to));
    expect(body).toEqual(expected);
    expect(body.length).toBeGreaterThan(0);
    expect(body.length).toBeLessThan(all.length);
    const onlyFrom = await json<LedgerResponse>(await request(`${API_ROUTES.ledger}?from=${from}`));
    expect(onlyFrom).toEqual(all.filter((e) => when(e) >= Date.parse(from)));
    // An entry finishing exactly at `to` is left out; at `from` it is kept.
    const edge = all[0] as LedgerEntry;
    const at = edge.finishedAt ?? edge.updatedAt;
    const exact = await json<LedgerResponse>(
      await request(
        `${API_ROUTES.ledger}?from=${encodeURIComponent(at)}&to=${encodeURIComponent(at)}`,
      ),
    );
    expect(exact).toEqual([]);
    const kept = await json<LedgerResponse>(
      await request(`${API_ROUTES.ledger}?from=${encodeURIComponent(at)}`),
    );
    expect(kept.some((e) => e.id === edge.id)).toBe(true);
  });

  it("400 with ApiError for a window that is not RFC 3339", async () => {
    const { request } = demoApp();
    for (const query of [
      "from=yesterday",
      "to=2026-11-10",
      "from=2026-11-10T00:00:00",
      "from=",
      "to=2026-13-45T00:00:00Z",
    ]) {
      const res = await request(`${API_ROUTES.ledger}?${query}`);
      expect(res.status, query).toBe(400);
      const body = await json<ApiError>(res);
      expect(body.ok).toBe(false);
      expect(body.error).toMatch(/RFC 3339/);
    }
  });

  it("grows as runs finish: the live run's entry appears once its pass completes", async () => {
    const { request, source } = demoApp();
    const before = await json<LedgerResponse>(await request(API_ROUTES.ledger));
    source.append(demoLive());
    const after = await json<LedgerResponse>(await request(API_ROUTES.ledger));
    expect(after).toHaveLength(before.length + 1);
    expect(after.find((e) => e.runId === "r_demo925")?.outcome.value).toBe("pending");
  });

  it("only GET and HEAD", async () => {
    const { request } = demoApp();
    const res = await request(API_ROUTES.ledger, { method: "POST", headers: { origin: ORIGIN } });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, HEAD");
  });
});

describe("isTimestamp", () => {
  it("accepts RFC 3339 date-times only", () => {
    for (const ok of [
      "2026-11-24T12:00:00Z",
      "2026-11-24t12:00:00.5+01:00",
      "2026-11-24T12:00:00.123456789z",
    ])
      expect(isTimestamp(ok), ok).toBe(true);
    for (const bad of ["2026-11-24", "2026-11-24T12:00Z", "2026-02-30T00:00:00Zx", "now", ""])
      expect(isTimestamp(bad), bad).toBe(false);
  });
});
