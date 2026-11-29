import { expect, it } from "vitest";
import { credentialRequest } from "../src/credential-lane.ts";

it("drains a streaming model response before allowing the lease to change hands", async () => {
  let drain: (() => Promise<void>) | undefined;
  let left = false;
  let canceled = false;
  const response = await credentialRequest(
    new Request("http://localhost/model"),
    async (_id, _lane, close) => {
      drain = close;
      return () => {
        left = true;
      };
    },
    "lease-test",
    "model",
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array([1]));
          },
          cancel() {
            canceled = true;
          },
        }),
      ),
  );
  const stream = response.body!.getReader();
  expect((await stream.read()).value).toEqual(new Uint8Array([1]));
  expect(left).toBe(false);
  await drain!();
  expect(canceled).toBe(true);
  expect(left).toBe(true);
  expect((await stream.read()).done).toBe(true);
});

it("never starts a credential-bearing request after admission closes", async () => {
  let called = false;
  const response = await credentialRequest(
    new Request("http://localhost/model"),
    async () => undefined,
    "lease-test",
    "model",
    async () => {
      called = true;
      return new Response();
    },
  );
  expect(response.status).toBe(403);
  expect(called).toBe(false);
});
