import { createHash, randomBytes } from "node:crypto";
import type { ApprovalChannel, Binding, Principal, RiskTier } from "@agentrail/contracts";
import {
  guardSinkCall,
  type PlacementFence,
  type PlacementRegistry,
  type PlacementScope,
} from "@agentrail/residency";
import type { DirectoryView, Result, WorkflowEngineOptions } from "@agentrail/workflow";
import { parseApprovalInvoke, type TeamsConversation, type TeamsSubject } from "./activity.ts";
import { type BotFrameworkVerifier, guidPattern } from "./bot-framework.ts";

type Store = WorkflowEngineOptions["store"];
export type TeamsTransaction = Parameters<Parameters<Store["transaction"]>[0]>[0];

export interface TeamsNonceBinding extends TeamsConversation {
  approvalId: string;
  artifactHash: string;
  installationId: string;
  expiresAt: number;
}

export interface TeamsInstallation {
  id: string;
  /** Factory cell scope from the enrolled installation. The Teams tenant ID is separate. */
  scope: PlacementScope;
}

export interface TeamsIdentityLink extends TeamsSubject {
  userId: string;
}

export interface TeamsApprovalSnapshot {
  /** Authoritative current reviewed artifact/head from the locked approval projection. */
  artifactHash: string;
  open: boolean;
  expiresAt?: number;
  risk: RiskTier;
  webRequired: boolean;
  channels: readonly ApprovalChannel[];
  requester: Principal;
  contributors: readonly Principal[];
  bindings: readonly Binding[];
  /** Authenticated, scoped web route. The URL itself conveys no approval authority. */
  evidenceUrl: string;
}

export interface TeamsDecisionInput {
  approvalId: string;
  artifactHash: string;
  bindings: readonly Binding[];
  installation: TeamsInstallation;
  subject: TeamsSubject;
  actor: Principal;
  decision: "approve";
  channel: Extract<ApprovalChannel, "teams">;
  at: number;
}

export type TeamsCallbackResult =
  | { kind: "recorded"; decisionId: string }
  | { kind: "web_handoff"; evidenceUrl: string }
  | { kind: "invalid_activity" | "unauthenticated" | "refused" };

export interface TeamsApprovalOptions {
  store: Pick<Store, "transaction">;
  verify: BotFrameworkVerifier;
  now?: () => number;
  placement?: { fence: PlacementFence; registry: Pick<PlacementRegistry, "lookup"> };
  installation(
    tx: TeamsTransaction,
    conversation: TeamsConversation,
  ): Promise<TeamsInstallation | undefined>;
  /** Only an active, explicit (tenantId, aadObjectId) link may produce a user ID. */
  identity(
    tx: TeamsTransaction,
    subject: TeamsSubject,
    installation: TeamsInstallation,
  ): Promise<TeamsIdentityLink | undefined>;
  directory(
    tx: TeamsTransaction,
    installation: TeamsInstallation,
  ): Promise<DirectoryView | undefined>;
  approval(
    tx: TeamsTransaction,
    installation: TeamsInstallation,
    approvalId: string,
  ): Promise<TeamsApprovalSnapshot | undefined>;
  /**
   * Run the canonical workflow approval policy and append the decision in this same transaction.
   * Use its live quorum, policy, and binding checks. No nested coordinator call or external write.
   */
  apply(tx: TeamsTransaction, input: TeamsDecisionInput): Promise<Result<{ decisionId: string }>>;
}

type Receipt = { actorId: string; aadObjectId: string; decisionId: string };
type NonceRecord = { binding: TeamsNonceBinding; receipt?: Receipt };

const refused = { kind: "refused" } as const;
// Leaving the store callback rolls back even if an adapter staged writes before refusing.
const decisionRefused = new Error("Teams decision refused");

function nonceKey(nonce: string): string {
  return `teams-approval:${createHash("sha256").update(nonce).digest("hex")}`;
}

export function createTeamsApprovalCallbacks(options: TeamsApprovalOptions) {
  const now = options.now ?? Date.now;

  async function fenced<T>(installation: TeamsInstallation, work: () => Promise<T>) {
    if (!options.placement) return { ok: true as const, value: await work() };
    const { registry, fence } = options.placement;
    return guardSinkCall(registry, installation.scope, { sink: "database", fence }, work);
  }

  return {
    /** Persist before rendering or sending a card. The wire contains only the random token. */
    async issue(input: TeamsNonceBinding): Promise<string> {
      const binding = { ...input, tenantId: input.tenantId.toLowerCase() };
      if (
        !guidPattern.test(binding.tenantId) ||
        !binding.conversationId.trim() ||
        binding.conversationId.length > 1024 ||
        !binding.approvalId.trim() ||
        !binding.artifactHash.trim() ||
        !binding.installationId.trim() ||
        !Number.isSafeInteger(binding.expiresAt)
      )
        throw new TypeError("Invalid Teams nonce binding");
      const nonce = randomBytes(32).toString("base64url");
      await options.store.transaction(async (tx) => {
        const { tenantId, conversationId } = binding;
        const installation = await options.installation(tx, { tenantId, conversationId });
        if (installation?.id !== binding.installationId)
          throw new Error("Teams installation is unavailable");
        const written = await fenced(installation, async () => {
          const key = nonceKey(nonce);
          if ((await tx.get("checkpoint", key)) !== undefined)
            throw new Error("Teams nonce already exists");
          if (binding.expiresAt <= now()) throw new TypeError("Expired Teams nonce binding");
          await tx.put("checkpoint", key, JSON.stringify({ binding } satisfies NonceRecord));
        });
        if (!written.ok) throw new Error("Teams installation placement is unavailable");
      });
      return nonce;
    },

    async handle(authorization: string | undefined, body: unknown): Promise<TeamsCallbackResult> {
      const invoke = parseApprovalInvoke(body);
      if (!invoke) return { kind: "invalid_activity" };
      if (!(await options.verify(authorization, invoke.serviceUrl)))
        return { kind: "unauthenticated" };

      const { tenantId, conversationId, aadObjectId, nonce } = invoke;
      const subject = { tenantId, aadObjectId };
      try {
        return await options.store.transaction(async (tx) => {
          const installation = await options.installation(tx, { tenantId, conversationId });
          if (!installation) return refused;
          const result = await fenced(installation, async (): Promise<TeamsCallbackResult> => {
            const key = nonceKey(nonce);
            const stored = await tx.get("checkpoint", key);
            if (stored === undefined) return refused;
            const { binding, receipt } = JSON.parse(stored) as NonceRecord;
            if (
              binding.tenantId !== tenantId ||
              binding.conversationId !== conversationId ||
              binding.installationId !== installation.id ||
              binding.expiresAt <= now()
            )
              return refused;

            const link = await options.identity(tx, subject, installation);
            if (link?.tenantId !== tenantId || link.aadObjectId !== aadObjectId) return refused;
            const { userId } = link;
            const directory = await options.directory(tx, installation);
            if (
              !userId ||
              directory?.mode !== "team" ||
              directory.user(userId)?.status !== "active"
            )
              return refused;
            const actor: Principal = { kind: "user", id: userId };
            if (!directory.can(actor, "approvals.decide") || binding.expiresAt <= now())
              return refused;
            if (receipt) {
              return receipt.actorId === userId && receipt.aadObjectId === aadObjectId
                ? { kind: "recorded", decisionId: receipt.decisionId }
                : refused;
            }

            const approval = await options.approval(tx, installation, binding.approvalId);
            if (!approval) return refused;
            if (
              [approval.requester, ...approval.contributors].some((party) =>
                directory.samePerson(actor, party),
              )
            )
              return refused;
            if (
              approval.open !== true ||
              (approval.expiresAt !== undefined && approval.expiresAt <= now()) ||
              approval.artifactHash !== binding.artifactHash ||
              (approval.risk !== "low" && approval.risk !== "medium") ||
              approval.webRequired !== false ||
              !approval.channels.includes("teams")
            )
              return { kind: "web_handoff", evidenceUrl: approval.evidenceUrl };

            // Recheck the fence at dispatch, after all asynchronous projection reads.
            const applied = await fenced(installation, async () => {
              const at = now();
              if (binding.expiresAt <= at) return refused;
              const outcome = await options.apply(tx, {
                approvalId: binding.approvalId,
                artifactHash: binding.artifactHash,
                bindings: approval.bindings,
                installation,
                subject,
                actor,
                decision: "approve",
                channel: "teams",
                at,
              });
              if (!outcome.ok) throw decisionRefused;
              const { decisionId } = outcome.value;
              const consumed = { binding, receipt: { actorId: userId, aadObjectId, decisionId } };
              await tx.put("checkpoint", key, JSON.stringify(consumed));
              return { kind: "recorded", decisionId } as const;
            });
            return applied.ok ? applied.value : refused;
          });
          return result.ok ? result.value : refused;
        });
      } catch (error) {
        if (error === decisionRefused) return refused;
        throw error;
      }
    },
  };
}
