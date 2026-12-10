/**
 * The fixture client's Phase 2 Wave 3 calls: connections and the Connect flow, web push
 * registrations, and context records, over the demo stores, with the refusals a coordinator
 * would give (a role, a replica) said as the HTTP client says them. Solo mode answers `NO_TEAM`.
 */
import type {
  ConnectEvent,
  NodeView,
  PreviewView,
  Principal,
  PushKeyResponse,
} from "@agentrail/contracts";
import { accessMessage, expandRoles, isReplica, may, type Viewer } from "../model/access.ts";
import { mayConnect, whyNotConnect } from "../model/connections.ts";
import { kindAccess, staleText, whyNotWrite } from "../model/context.ts";
import type { ContextWrite, PolicyWrite, Result } from "./client.ts";
import { BROWSER_FLOW_REFUSED, NO_TEAM, NOT_FOUND, NOT_SERVED } from "./client.ts";
import { createDemoConnections } from "./demo/connections.ts";
import { createDemoContext, type DemoWrite } from "./demo/context.ts";
import { createDemoMcpSetup } from "./demo/mcp-setup.ts";
import { DEMO_DIRECTORY } from "./demo/team.ts";
import { createDemoPolicy, demoBudgets, demoFindings } from "./demo/wave4-team.ts";
import type { Scheduler } from "./fixture-client.ts";
import type { TeamHttp } from "./team-http.ts";

/**
 * A VAPID public key for the demo: the example key of RFC 8292, section 3.2 (synthetic; nothing
 * holds its private half here).
 */
export const DEMO_VAPID_KEY =
  "BA1Hxzyi1RUM1b5wjxsn7nGxAszw2u61m164i3MrAIxHF6YK5h4SDYic-dRuU_RCPCfA5aq9ojSwk5Y2EmClBPs";

/** How long the demo's sign-in takes after it shows the link. */
export const DEMO_CONNECT_MS = 1500;

export type FixtureTeamOptions = {
  scheduler: Scheduler;
  team: boolean;
  viewer: () => Viewer;
  node: () => NodeView | undefined;
  wait: <T>(v: T) => Promise<T>;
  /** The connect flows the viewer may use (default both) */
  connectFlows?: ("browser" | "device")[];
  /** Wave 4: a run's open previews, from the demo backend */
  previews?: (runId: string) => PreviewView[];
};

export type FixtureTeam = TeamHttp & {
  /** Someone else revises a context record, so the next write on the old digest is stale */
  simulateContextEdit(recordId: string): boolean;
  /** Wave 4: another admin sets a new team policy version, so a save on the old one is stale */
  simulatePolicyEdit(): void;
  /** Wave 4: the findings report's blobs (Markdown and JSON), served by `getBlob` */
  findingsBlob(hash: string): { mediaType: string; text: string } | null;
};

/** A directory person as a `Principal`, with their display name. */
const principalOf = (id: string): Principal => {
  const u = DEMO_DIRECTORY.users.find((x) => x.id === id);
  return { kind: "user", id, ...(u?.displayName ? { displayName: u.displayName } : {}) };
};

const replicaError = (node: NodeView | undefined) =>
  accessMessage({
    ok: false,
    error: "read-only replica",
    code: "read_only_replica",
    coordinator: {
      node: node?.coordinator ?? "coordinator",
      ...(node?.coordinatorUrl ? { url: node.coordinatorUrl } : {}),
    },
  });

export function createFixtureTeam(o: FixtureTeamOptions): FixtureTeam {
  const connections = createDemoConnections(
    o.scheduler.now,
    o.connectFlows ? { flows: o.connectFlows } : {},
  );
  const context = createDemoContext(o.scheduler.now);
  const mcpSetup = createDemoMcpSetup();
  /** As the server's rule: Config Studio's write permission and the team's connections */
  const mayWriteMcp = () => {
    const v = o.viewer();
    return (may(v, "team_policy.manage") || may(v, "nodes.manage")) && may(v, "connections.manage");
  };
  const policy = createDemoPolicy(o.scheduler.now);
  /** Maintainers and admins are the findings report's audience (ADR-0015's roles, expanded) */
  const reportFor = () => {
    const roles = expandRoles(o.viewer().roles);
    return demoFindings(roles.has("maintainer") || roles.has("admin"));
  };
  const push = new Map<string, { userId: string; endpoint: string }>();
  let nextPush = 1;
  const noTeam = { ok: false as const, error: NO_TEAM };
  const { wait } = o;

  /** A refusal before any rule: a replica writes nothing */
  const onReplica = (): { ok: false; error: string } | undefined => {
    const node = o.node();
    return isReplica(node) ? { ok: false, error: replicaError(node) } : undefined;
  };

  const written = (w: DemoWrite): ContextWrite => {
    if (w.ok) return w;
    if (w.code === "stale_revision")
      return {
        ok: false,
        error: staleText(),
        stale: { current: w.current ?? "" },
      };
    return { ok: false, error: w.error };
  };

  return {
    listConnections: () =>
      wait(o.team ? { ok: true as const, value: connections.list(o.viewer().id) } : noTeam),

    async connect(request, onPrompt, signal): Promise<Result> {
      if (!o.team) return wait(noTeam);
      const replica = onReplica();
      if (replica) return wait(replica);
      if (!mayConnect(o.viewer(), o.node(), request.scope))
        return wait({ ok: false, error: whyNotConnect(request.scope) });
      if (!connections.has(request.server))
        return wait({ ok: false, error: "This factory has no server by that name" });
      if (!connections.allows(request.flow))
        return wait({ ok: false, error: BROWSER_FLOW_REFUSED });
      const userId = o.viewer().id;
      const events: ConnectEvent[] = connections.script(request);
      return new Promise<Result>((resolve) => {
        let cancel = () => {};
        const abort = () => {
          cancel();
          resolve({ ok: false, error: "Cancelled" });
        };
        if (signal?.aborted) return abort();
        signal?.addEventListener("abort", abort, { once: true });
        const play = (i: number) => {
          const e = events[i];
          if (!e) return resolve({ ok: false, error: "The demo stream ended early" });
          if ("prompt" in e) {
            onPrompt(e.prompt);
            cancel = o.scheduler.after(DEMO_CONNECT_MS, () => play(i + 1));
            return;
          }
          signal?.removeEventListener("abort", abort);
          if ("connected" in e) {
            connections.grant(request, userId);
            resolve({ ok: true, value: undefined });
          } else resolve({ ok: false, error: e.error });
        };
        cancel = o.scheduler.after(0, () => play(0));
      });
    },

    getMcpSetup() {
      if (!o.team) return wait(noTeam);
      const replica = isReplica(o.node());
      return wait({
        ok: true as const,
        value: {
          ...mcpSetup.get(
            !replica && mayWriteMcp(),
            !replica && may(o.viewer(), "work_items.create"),
          ),
          ...(replica
            ? {
                readOnly: {
                  code: "replica",
                  reason: "This is a read-only replica: add MCP servers on the coordinator.",
                },
              }
            : {}),
        },
      });
    },

    saveMcpServer(server, body) {
      if (!o.team) return wait(noTeam);
      const replica = onReplica();
      if (replica) return wait(replica);
      if (!mayWriteMcp())
        return wait({ ok: false as const, error: "Your role can't add MCP servers here." });
      return wait({ ok: true as const, value: mcpSetup.save(server, body) });
    },

    testMcpConnection(server, request) {
      if (!o.team) return wait(noTeam);
      const replica = onReplica();
      if (replica) return wait(replica);
      if (!may(o.viewer(), "work_items.create"))
        return wait({ ok: false as const, error: "Your role can't run a connection test." });
      const result = mcpSetup.test(server, request, o.scheduler.now());
      return wait(
        result
          ? { ok: true as const, value: result }
          : { ok: false as const, error: "This factory has no server by that name" },
      );
    },

    pushKey: () =>
      wait(
        o.team
          ? { ok: true as const, value: { publicKey: DEMO_VAPID_KEY } satisfies PushKeyResponse }
          : noTeam,
      ),

    registerPush(subscription) {
      if (!o.team) return wait(noTeam);
      const replica = onReplica();
      if (replica) return wait(replica);
      const userId = o.viewer().id;
      for (const [id, p] of push) if (p.endpoint === subscription.endpoint) push.delete(id);
      const registrationId = `push_${nextPush++}`;
      push.set(registrationId, { userId, endpoint: subscription.endpoint });
      return wait({ ok: true as const, value: { registrationId } });
    },

    unregisterPush(registrationId) {
      if (!o.team) return wait(noTeam);
      const replica = onReplica();
      if (replica) return wait(replica);
      const p = push.get(registrationId);
      if (p && p.userId === o.viewer().id) push.delete(registrationId);
      return wait({ ok: true as const, value: undefined });
    },

    searchContext: (query) =>
      wait(o.team ? { ok: true as const, value: context.search(query) } : noTeam),

    getContextRecord(id) {
      if (!o.team) return wait(noTeam);
      const r = context.record(id);
      return wait(r ? { ok: true as const, value: r } : { ok: false as const, error: NOT_FOUND });
    },

    createContextRecord(request) {
      if (!o.team) return wait(noTeam);
      const replica = onReplica();
      if (replica) return wait(replica);
      if (!may(o.viewer(), kindAccess(request.kind)))
        return wait({ ok: false as const, error: whyNotWrite(request.kind) });
      return wait(written(context.create(request, `user:${o.viewer().id}`)));
    },

    changeContextRecord(id, change) {
      if (!o.team) return wait(noTeam);
      const replica = onReplica();
      if (replica) return wait(replica);
      const kind = context.kindOf(id);
      if (!kind) return wait({ ok: false as const, error: NOT_FOUND });
      if (!may(o.viewer(), kindAccess(kind)))
        return wait({ ok: false as const, error: whyNotWrite(kind) });
      return wait(written(context.change(id, change, `user:${o.viewer().id}`)));
    },

    simulateContextEdit: (recordId) => context.simulateEdit(recordId, "user:u_jun"),

    // Wave 4 (ADR-0019, ADR-0020, P2-44)
    getTeamPolicy: () => wait(o.team ? { ok: true as const, value: policy.get() } : noTeam),

    putTeamPolicy(put): Promise<PolicyWrite> {
      if (!o.team) return wait(noTeam);
      const replica = onReplica();
      if (replica) return wait(replica);
      if (!may(o.viewer(), "team_policy.manage"))
        return wait({
          ok: false,
          error: accessMessage({
            ok: false,
            error: "role required",
            code: "role_required",
            needs: ["admin"],
          }),
        });
      const r = policy.put(put, principalOf(o.viewer().id));
      if (r.ok) return wait(r);
      if (r.code === "stale_policy")
        return wait({
          ok: false,
          error: "Someone set a newer version of the team policy since you read it",
          ...(r.current ? { stale: r.current } : {}),
        });
      return wait({
        ok: false,
        error: "The policy isn't valid: nothing was saved",
        problems: r.problems ?? [],
      });
    },

    listBudgets: () =>
      wait(
        o.team
          ? { ok: true as const, value: demoBudgets(o.scheduler.now()) }
          : { ok: false as const, error: NOT_SERVED },
      ),

    listPreviews: (runId) =>
      wait({ ok: true as const, value: { previews: o.previews?.(runId) ?? [] } }),

    listFindingsReports: () =>
      wait({ ok: true as const, value: o.team ? reportFor().reports : [] }),

    simulatePolicyEdit() {
      policy.simulateSet(principalOf("u_jun"));
    },

    findingsBlob: (hash) => (o.team ? demoFindings(false).blob(hash) : null),
  };
}
