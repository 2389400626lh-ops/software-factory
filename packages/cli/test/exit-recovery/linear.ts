/** Synthetic Linear session polling and progress effects using the Linear GraphQL fixtures. */
import { TEAM_API_ROUTES } from "@agentrail/contracts";
import { expect } from "vitest";
import {
  appUserId,
  graphqlSession,
  organizationId,
  page,
  person,
  sourceId,
} from "../../../linear/test/fixtures/linear.ts";
import { SLUG } from "../serve-workers/support.ts";
import { receiver } from "./receiver.ts";
import type { Recovery, Run } from "./scenario.ts";

export type LinearEffect = "linear.comment" | "linear.agent_activity";

export async function linearReceiver() {
  let available = false;
  let createdAt: string | undefined;
  function commentGate() {
    return { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  }
  let heldComment: ReturnType<typeof commentGate> | undefined;
  const comments = new Map<string, { id: string; url: string; issue: { id: string } }>();
  const activities = new Map<string, { id: string; agentSession: { id: string } }>();
  const identity = { viewer: { id: appUserId, app: true }, organization: { id: organizationId } };
  const sink = await receiver(async ({ path, body }) => {
    expect(path).toBe("/graphql");
    const { query, variables } = JSON.parse(body.toString());
    const data = (fields: object) => Response.json({ data: { ...identity, ...fields } });
    const id = variables.id;
    if (query.includes("query PollSessions"))
      return {
        answer: data({ agentSessions: page(available ? [{ ...graphqlSession, createdAt }] : []) }),
      };
    if (query.includes("query PollPrompts")) return { answer: data({ agentActivities: page([]) }) };
    if (query.includes("query ProgressSession"))
      return { answer: data({ agentSession: graphqlSession }) };
    if (query.includes("query FindComment")) {
      const comment = comments.get(id);
      return { answer: data({ comments: page(comment ? [comment] : []) }) };
    }
    if (query.includes("query FindActivity")) {
      const activity = activities.get(id);
      return { answer: data({ agentActivities: page(activity ? [activity] : []) }) };
    }
    if (query.includes("mutation CreateComment")) {
      const { id, issueId } = variables.input;
      expect(issueId).toBe(graphqlSession.issue.id);
      if (heldComment) {
        const gate = heldComment;
        heldComment = undefined;
        gate.entered.resolve();
        await gate.release.promise;
      }
      const comment = {
        id,
        url: "https://linear.app/example/issue/EX-1#comment",
        issue: { id: issueId },
      };
      comments.set(id, comment);
      return {
        effect: "linear.comment",
        answer: data({ commentCreate: { success: true, comment } }),
      };
    }
    if (query.includes("mutation CreateActivity")) {
      const { id, agentSessionId } = variables.input;
      expect(agentSessionId).toBe(graphqlSession.id);
      const agentActivity = { id, agentSession: { id: agentSessionId } };
      activities.set(id, agentActivity);
      return {
        effect: "linear.agent_activity",
        answer: data({ agentActivityCreate: { success: true, agentActivity } }),
      };
    }
    throw Error("Unexpected Linear GraphQL operation");
  });
  return {
    ...sink,
    holdCommentBeforeCommit() {
      const gate = commentGate();
      heldComment = gate;
      return { entered: gate.entered.promise, release: () => gate.release.resolve() };
    },
    publish() {
      createdAt = new Date().toISOString();
      available = true;
    },
  };
}

export function configureLinear(sink: Awaited<ReturnType<typeof linearReceiver>>) {
  return {
    files: {
      "factory.yaml": `# Synthetic fixture for ADR-0018 lookup recovery via Linear polling.
apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  intake:
    sources:
      - id: ${sourceId}
        type: linear.agent_session_created
        filter: { repo: ${SLUG} }
        workflow: acme.remote
  pools:
    workers: { providers: [{ type: local, isolation: direct }] }
  routing: [{ default: workers }]
  defaults: { runner: default, harness: claude-code }
  integrations:
    linear:
      source: ${sourceId}
      organization: ${organizationId}
      app_user: ${appUserId}
      poll: true
`,
      "workflows/acme.yaml": `# Synthetic fixture for ADR-0014 and ADR-0018 with Linear's two progress effectors.
apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.remote, version: 1 }
spec:
  artifacts: { change: { type: git/change } }
  stages:
    - { id: implement, kind: agent, agent: implement, permissions: workspace_write, outputs: [change] }
    - { id: comment, kind: effect, effector: linear.comment, with: { body: "Changed the shortcut." } }
    - { id: activity, kind: effect, effector: linear.agent_activity, with: { body: "Ready to review.", type: response } }
`,
    },
    provider: {
      origin: sink.origin,
      routes: { "api.linear.app": "" },
      secrets: { "linear.token": "test-token-linear" },
    },
    async start(r: Recovery, fault?: "killed" | "cut off"): Promise<Run> {
      expect(
        await r.post(TEAM_API_ROUTES.users, {
          kind: "bind_identity",
          id: "tester.owner",
          identity: { kind: "linear", organization: organizationId, user: person.id },
        }),
      ).toMatchObject({ ok: true, value: { status: 202 } });
      const a = await r.startWorkers(fault);
      sink.publish();
      const runs = await r.h.until(
        r.h.runs,
        (runs) => runs.length === 1,
        "the polled Linear run",
        30_000,
      );
      const id = runs[0]?.id;
      if (!id) throw Error("Missing Linear run");
      if (a && fault) await r.recoverWorker(id, a, fault);
      return { id };
    },
  };
}
