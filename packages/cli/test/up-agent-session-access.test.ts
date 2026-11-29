import { readFile } from "node:fs/promises";
import { type Role, type SessionEvent, TEAM_API_ROUTES } from "@agentrail/contracts";
import { isWhoIs, REMOTE_ADDR_HEADER } from "@agentrail/net";
import { createApp, memorySource } from "@agentrail/server";
import { expect, it } from "vitest";
import { agentSessionOptions } from "../src/up-agents-runtime.ts";

it("withholds all live transcript frames from read-only team viewers", async () => {
  const who: unknown = JSON.parse(
    await readFile(
      new URL("../../../go/factory-net/internal/api/testdata/whois-user.json", import.meta.url),
      "utf8",
    ),
  );
  if (!isWhoIs(who)) throw Error("invalid WhoIs fixture");
  const origin = "https://factory.test";
  const me = { kind: "user", id: "sam.owner" } as const;
  const sample: SessionEvent = {
    runId: "r_fixture",
    stage: { id: "implement", attempt: 1 },
    leaseId: "l_fixture",
    seq: 1,
    at: new Date(0).toISOString(),
    event: { type: "message", text: "transcript fixture" },
  };
  const source = memorySource([]);
  source.hasRun = async (id) => id === sample.runId;
  let role: Role = "viewer";
  let opened = 0;
  const app = createApp({
    source,
    version: "test",
    me,
    port: () => 443,
    team: {
      node: "factory",
      directory: () => ({
        owner: me.id,
        users: [
          { id: me.id, status: "active", roles: ["admin"], identities: [] },
          {
            id: "alice.chen",
            status: "active",
            roles: [role],
            identities: [{ kind: "tailnet", id: "2", login: "alice" }],
          },
        ],
        bindings: [],
        groups: [],
      }),
      tailnet: {
        hosts: ["factory.test"],
        port: 443,
        stateDir: "/tmp",
        tls: "tailnet-cert",
        net: {
          whois: async () => ({ ok: true, value: who }),
          expose: async (request) => ({ ok: true, value: { ...request, tls: "tailnet-cert" } }),
          unexpose: async () => ({ ok: true, value: undefined }),
        },
      },
    },
    wave4: agentSessionOptions(
      {
        session: () => {
          opened++;
          return new ReadableStream({
            start(controller) {
              controller.enqueue(sample);
              controller.close();
            },
          });
        },
      },
      true,
    ),
  });
  const read = () =>
    app.fetchOn("tailnet")(
      new Request(origin + TEAM_API_ROUTES.runSession.replace(":id", sample.runId), {
        headers: { host: "factory.test", origin, [REMOTE_ADDR_HEADER]: "100.64.0.1:1234" },
      }),
    );
  try {
    expect(await (await read()).text()).not.toContain(sample.event.text);
    expect(opened).toBe(0);
    for (const allowed of ["maintainer", "admin"] as const) {
      role = allowed;
      expect(await (await read()).text()).toContain(sample.event.text);
    }
    expect(opened).toBe(2);
  } finally {
    app.closeStreams();
  }
});
