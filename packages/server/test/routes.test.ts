import type {
  ApiError,
  HealthResponse,
  InboxResponse,
  MeResponse,
  RunActionRequest,
  RunActionResponse,
  RunDetailResponse,
  RunsResponse,
} from "@agentrail/contracts";
import { API_ROUTES } from "@agentrail/contracts";
import { describe, expect, it, vi } from "vitest";
import { HEAD_HEADER } from "../src/index.ts";
import { demoApp, demoEvents, ORIGIN, OWNER } from "./helpers.ts";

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
    });
    expect(res.headers.get("cache-control")).toBe("no-store");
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
    expect(runs.map((r) => r.id)).toEqual([
      "r_demo925",
      "r_demo902",
      "r_demo921",
      "r_demo917",
      "r_demo913",
    ]);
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

  it("inbox: gate asks only", async () => {
    const { request } = demoApp();
    const res = await request(API_ROUTES.inbox);
    expect(res.status).toBe(200);
    const items = await json<InboxResponse>(res);
    expect(items.map((i) => i.kind).sort()).toEqual(["blocked", "blocked", "inconclusive"]);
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

  it("404 for an unknown run", async () => {
    const { request } = demoApp({ actions: async () => ({ ok: true }) });
    const res = await request(
      route(API_ROUTES.runActions, "r_unknown"),
      post({ kind: "rerun_gate" }),
    );
    expect(res.status).toBe(404);
  });
});
