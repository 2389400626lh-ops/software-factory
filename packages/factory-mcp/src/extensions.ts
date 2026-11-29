import type { StoreTransaction } from "@agentrail/store";
import { accessIn, leaseState, type WorkflowEngine } from "@agentrail/workflow";
import { z } from "zod";
import type { Scope, Session } from "./sessions.ts";
import { key, leaseId, tool } from "./tool.ts";

const question = z.strictObject({
  leaseId,
  key,
  question: z.string().min(1).max(2048),
  options: z.array(z.string().min(1).max(256)).max(16).optional(),
  context: z.string().max(4096).optional(),
});
const args = z.record(z.string(), z.unknown()).refine((v) => JSON.stringify(v).length <= 16384);
const proposal = z.strictObject({
  leaseId,
  key,
  // EffectorRef in common.schema.json, including effectors contributed by packs.
  action: z
    .string()
    .max(128)
    .regex(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/),
  summary: z.string().min(1).max(2048),
  params: args.optional(),
});
const request = z.strictObject({
  kind: z.enum(["skill", "mcp"]),
  query: z.string().min(1).max(256),
  max: z.int().min(1).max(32).optional(),
});

type Refusal = { ok: false; error: string; message?: string };
type Recorder<Input, Receipt> = (
  input: Input,
  session: Session,
  tx: StoreTransaction,
) => Promise<({ ok: true } & Receipt) | Refusal>;

export type ExtraTool = {
  name: string;
  description: string;
  inputSchema: z.ZodObject;
  scope: Scope;
  call: (args: Record<string, unknown>, session: Session, signal: AbortSignal) => Promise<unknown>;
};

export type ExtensionOptions = {
  /** Record in tx, deduplicating retries by session, operation and key. */
  onAsk?: Recorder<z.output<typeof question>, { questionId: string }>;
  /** Record a pending proposal for human review in tx, deduplicating retries. */
  onProposeAction?: Recorder<z.output<typeof proposal>, { proposalId: string }>;
  /** Apply the run's profile and catalog policy before returning approved text. */
  onRequestResources?: (
    input: { kind: "skill"; query: string; max: number },
    session: Session,
  ) => Promise<{ ok: true; skills: readonly { name: string; text: string }[] } | Refusal>;
  extraTools?: readonly ExtraTool[];
};

export function extensionTools(
  opts: ExtensionOptions & { engine: WorkflowEngine },
  session: Session,
) {
  async function record<Input extends { leaseId: string }, Receipt>(
    input: Input,
    callback: Recorder<Input, Receipt> | undefined,
    unavailable: string,
  ) {
    if (!session.scopes.includes("context.record"))
      return { ok: false, error: "scope_required", scope: "context.record" };
    if (!callback) return { ok: false, error: unavailable };
    const result = await opts.engine.core.leases.under(async (tx) => {
      const rec = await accessIn(tx, input.leaseId);
      const now = opts.engine.clock();
      if (
        !rec ||
        rec.worker !== session.worker ||
        rec.runId !== session.runId ||
        rec.trusted ||
        rec.closed ||
        rec.handingBack ||
        now >= session.expiresAt ||
        !(await leaseState(tx, rec.fence, now)).live
      )
        return { ok: false, error: "unknown_claim" };
      return callback(input, session, tx);
    });
    return result.ok ? result.value : { ok: false, error: result.error };
  }
  const visible = (opts.extraTools ?? []).filter((entry) => session.scopes.includes(entry.scope));
  return [
    tool(
      "ask",
      "Record a question as a repository note attributed to this run for human review.",
      question,
      (input) => record(input, opts.onAsk, "ask_unavailable"),
    ),
    tool(
      "propose_action",
      "Record a proposed effector action as a repository note attributed to this run for human review.",
      proposal,
      (input) => record(input, opts.onProposeAction, "propose_action_unavailable"),
    ),
    tool(
      "resources.request",
      "Request approved text skills for this run.",
      request,
      async ({ kind, query, max = 8 }) => {
        if (kind === "mcp")
          return {
            ok: false,
            error: "requires_new_stage",
            message:
              "Adding a new MCP server requires a harness restart in a new stage with policy approval.",
          };
        if (!opts.onRequestResources) return { ok: false, error: "resources_unavailable" };
        const result = await opts.onRequestResources({ kind, query, max }, session);
        return result.ok
          ? {
              ok: true,
              skills: result.skills.slice(0, max).map(({ name, text }) => ({ name, text })),
            }
          : result;
      },
    ),
    tool(
      "tools.describe",
      "List extended tool definitions or look one up by name.",
      z.strictObject({ name: key.optional() }),
      async ({ name }) => ({
        tools: visible
          .filter((t) => name === undefined || t.name === name)
          .map(({ name, description, inputSchema }) => ({
            name,
            description,
            inputSchema: z.toJSONSchema(inputSchema),
          })),
      }),
    ),
    tool(
      "tools.call",
      "Call a scoped extended tool with its declared arguments.",
      z.strictObject({ name: key, arguments: args.optional() }),
      async ({ name, arguments: input = {} }, signal) => {
        const entry = visible.find((t) => t.name === name);
        if (!entry) return { ok: false, error: "tool_unavailable" };
        const parsed = entry.inputSchema.safeParse(input);
        if (!parsed.success) return { ok: false, error: "invalid_arguments" };
        return entry.call(parsed.data, session, signal);
      },
    ),
  ];
}
