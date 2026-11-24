import { afterEach, describe, expect, it } from "vitest";
import { type RunningServer, serve } from "../src/index.ts";

let server: RunningServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe("serve", () => {
  it("round-trips method, headers, body and status on loopback", async () => {
    server = await serve(
      async (request) =>
        new Response(
          JSON.stringify({
            method: request.method,
            path: new URL(request.url).pathname,
            type: request.headers.get("content-type"),
            body: await request.text(),
          }),
          { status: 201, headers: { "content-type": "application/json", "x-test": "yes" } },
        ),
      { port: 0 },
    );
    const response = await fetch(`http://127.0.0.1:${server.port}/token?x=1`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "a=1&b=2",
    });
    expect(response.status).toBe(201);
    expect(response.headers.get("x-test")).toBe("yes");
    expect(await response.json()).toEqual({
      method: "POST",
      path: "/token",
      type: "application/x-www-form-urlencoded",
      body: "a=1&b=2",
    });
  });

  it("refuses a body over the limit and hides handler errors", async () => {
    server = await serve(
      () => {
        throw new Error("secret detail that must not reach the client");
      },
      { port: 0, maxBodyBytes: 100 },
    );
    const big = await fetch(`http://127.0.0.1:${server.port}/`, {
      method: "POST",
      body: "x".repeat(5000),
    }).then(
      (response) => response.status,
      () => 413,
    );
    expect(big).toBe(413);
    const failed = await fetch(`http://127.0.0.1:${server.port}/`);
    expect(failed.status).toBe(500);
    expect(await failed.text()).toBe('{"error":"server_error"}');
  });
});
