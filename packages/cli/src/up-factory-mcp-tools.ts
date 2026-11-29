import { createSecretGuard, parseSkillRef, redactPromptStrings } from "@agentrail/agent-stage";
import { type ContextService, canonical, idFor, sha256 } from "@agentrail/context";
import { type FactoryMcpOptions, factoryMcpHandler, type Session } from "@agentrail/factory-mcp";
import type { ResourceResolver } from "@agentrail/resources";
import type { StoreTransaction } from "@agentrail/store";
import { accessIn, leaseRecords, leaseState } from "@agentrail/workflow";

export type CoordinatorTools = {
  credentials: () => Iterable<string>;
  searchSkills?: ResourceResolver["searchSkills"];
};

/** The lease transaction authorizes the exact note. Publishing it uses context's own
 * transaction and idempotency key, and must finish before the caller receives its receipt. */
export function coordinatorMcpHandler(options: FactoryMcpOptions, services: CoordinatorTools) {
  const { context, engine } = options;
  const records = leaseRecords(engine.options.store);
  const onRequestResources: NonNullable<FactoryMcpOptions["onRequestResources"]> = async (
    { query, max },
    session,
  ) => {
    const leases = (await records.open()).filter(
      (r) => r.worker === session.worker && r.runId === session.runId && !r.handingBack,
    );
    // The tool has no lease argument. Never guess which branch's profile grants access.
    const lease = leases.length === 1 ? leases[0] : undefined;
    if (!lease) return { ok: false, error: "ambiguous_or_missing_claim" };
    const { profile, resources, agent } = lease.request;
    if (!services.searchSkills || !profile?.spec.resources?.extra_skills?.search)
      return { ok: false, error: "policy_denied" };
    const usageKey = JSON.stringify(["factory-mcp:skills", lease.leaseId]);
    const readLoaded = async (tx: StoreTransaction): Promise<string[]> =>
      JSON.parse((await tx.get("lease", usageKey)) ?? "[]");
    const loaded = await engine.options.store.transaction(readLoaded);
    const initial = resources?.skills ?? [];
    const taken = initial.map((s) => s.name);
    for (const ref of agent.meta.skills ?? []) {
      const parsed = parseSkillRef(ref);
      if (parsed.ok) taken.push(parsed.value.name);
    }
    const result = await services.searchSkills(
      profile,
      query,
      {
        taken: [...taken, ...loaded],
        extras: initial.filter((s) => s.extra).length + loaded.length,
      },
      AbortSignal.timeout(30_000),
    );
    if (!result.ok) return { ok: false, error: result.error.code };
    const selected = result.value.skills.slice(0, max).flatMap((s) => {
      const file = s.files.find((f) => f.path === "SKILL.md");
      return file ? [{ name: s.name, text: new TextDecoder().decode(file.content) }] : [];
    });
    // A concurrent request may have used the remaining allowance during catalog I/O.
    const committed = await engine.core.leases.under(async (tx) => {
      const current = await accessIn(tx, lease.leaseId);
      const now = engine.clock();
      if (
        !current ||
        current.closed ||
        current.handingBack ||
        now >= session.expiresAt ||
        !(await leaseState(tx, lease.fence, now)).live
      )
        return { ok: false as const, error: "unknown_claim" };
      const prior = await readLoaded(tx);
      const room =
        (profile.spec.resources?.extra_skills?.max ?? 0) -
        initial.filter((s) => s.extra).length -
        prior.length;
      const skills = selected.filter((s) => !prior.includes(s.name)).slice(0, Math.max(0, room));
      await tx.put("lease", usageKey, JSON.stringify([...prior, ...skills.map((s) => s.name)]));
      return { ok: true as const, skills };
    });
    return committed.ok ? committed.value : { ok: false, error: committed.error };
  };
  return async (request: Request) => {
    const notes: Parameters<ContextService["create"]>[] = [];
    async function authorize(
      operation: "ask" | "propose_action",
      input: { key: string; leaseId: string },
      data: Record<string, unknown>,
      session: Session,
      tx: StoreTransaction,
    ) {
      const lease = await accessIn(tx, input.leaseId);
      if (!lease) return { ok: false as const, error: "unknown_claim" };
      const guard = createSecretGuard();
      for (const credential of services.credentials()) guard.addCredential(credential);
      const bearer = request.headers.get("authorization")?.split(/\s+/)[1];
      if (bearer) guard.addCredential(bearer);
      const key = sha256(canonical([session.worker, operation, input.key]));
      const body = canonical(redactPromptStrings(data, guard.redact, data));
      if (guard.leaks(body)) return { ok: false as const, error: "credential_in_content" };
      const recordId = idFor("ctx", key);
      const note: Parameters<ContextService["create"]> = [
        {
          key,
          actor: { kind: "agent", runId: session.runId, harness: "factory-mcp" },
          correlationId: session.runId,
        },
        {
          recordId,
          kind: "note",
          content: {
            runId: session.runId,
            scope: { level: "repository", repository: lease.request.repo.slug },
            title: operation === "ask" ? "Agent question" : "Pending action proposal",
            body,
          },
        },
      ];
      const receiptKey = `factory-mcp:note:${key}`;
      const encoded = canonical(note);
      const prior = await tx.get("lease", receiptKey);
      if (prior !== undefined && prior !== encoded)
        return { ok: false as const, error: "key_conflict" };
      if (!prior) await tx.put("lease", receiptKey, encoded);
      notes.push(note);
      return { ok: true as const, recordId };
    }
    const response = await factoryMcpHandler({
      ...options,
      onRequestResources,
      onAsk: async ({ key, leaseId, ...question }, session, tx) => {
        const result = await authorize("ask", { key, leaseId }, question, session, tx);
        return result.ok ? { ok: true, questionId: result.recordId } : result;
      },
      onProposeAction: async ({ key, leaseId, ...proposal }, session, tx) => {
        const result = await authorize("propose_action", { key, leaseId }, proposal, session, tx);
        return result.ok ? { ok: true, proposalId: result.recordId } : result;
      },
    })(request);
    for (const note of notes) {
      // The store can fail at commit after the callback returns.
      const accepted = await engine.options.store.transaction((tx) =>
        tx.get("lease", `factory-mcp:note:${note[0].key}`),
      );
      if (accepted !== canonical(note) || !(await context.create(...note)).ok)
        return new Response(null, { status: 503 });
    }
    return response;
  };
}
