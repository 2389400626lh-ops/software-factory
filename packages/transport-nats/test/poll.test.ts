import { okResponse, WORKER_ROUTES, workerClient } from "@agentrail/sync";
import { expect, it } from "vitest";
import { type PollClock, pollWorker } from "../src/index.ts";
import { Loopback } from "./loopback.ts";

for (const outage of ["stopped", "dropped"] as const) {
  it("claims committed work over HTTPS after a " + outage + " wake-up", async () => {
    const broker = new Loopback();
    const stop = new AbortController();
    const intervalMs = 100,
      requestBudgetMs = 10;
    let now = 0,
      committedAt = -1,
      claimedAt = -1,
      claims = 0;
    const pending: string[] = [];
    const coordinator = { transport: "https", origin: "https://test-coordinator.invalid" } as const;
    const worker = workerClient({
      coordinator,
      transport: {
        async request(peer, request) {
          expect(peer).toEqual(coordinator);
          expect(request.method).toBe("POST");
          expect(request.path).toBe(WORKER_ROUTES.claim);
          expect(request.signal?.aborted).toBe(false);
          claims++;
          const id = pending.shift();
          now += requestBudgetMs;
          return { ok: true, value: okResponse(id ? { lease: { leaseId: id } } : null) };
        },
      },
    });
    const clock: PollClock = {
      now: () => now,
      async sleep(ms) {
        const next = now + ms;
        // Commit just after the previous request's read, while the worker is idle.
        now++;
        pending.push("committed-work");
        committedAt = now;
        broker.online = outage !== "stopped";
        const subject = "sf.cell.tenant.team.notices.dispatch_wakeup";
        const send = broker.publish(
          { discard: "new", subjects: [subject] },
          {
            subject,
            body: { id: "row1", kind: "dispatch_wakeup" },
            headers: { "Nats-Msg-Id": subject + ".row1" },
          },
        );
        if (outage === "stopped") await expect(send).rejects.toThrow("broker stopped");
        else {
          await send;
          broker.messages.length = 0;
        }
        now = next;
      },
    };
    await pollWorker(
      {
        intervalMs,
        requestBudgetMs,
        onError(error) {
          throw error;
        },
        async claimOverHttps(signal) {
          const reply = await worker.claim(
            "test-worker",
            { claimId: `poll-${claims}`, free: 1, waitMs: 0 },
            signal,
          );
          if (!reply.ok) throw new Error(reply.error.message);
          if (reply.value) {
            expect(reply.value.lease.leaseId).toBe("committed-work");
            claimedAt = now;
            stop.abort();
          }
        },
      },
      stop.signal,
      clock,
    );
    expect(claims).toBe(2);
    expect(claimedAt).toBe(intervalMs + requestBudgetMs);
    expect(claimedAt - committedAt).toBeLessThanOrEqual(intervalMs + requestBudgetMs);
  });
}
