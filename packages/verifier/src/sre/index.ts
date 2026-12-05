import { type CacheAwareEvaluator, digestOfSync, type GateContext } from "@agentrail/gates";

export interface IncidentScope {
  tenant: string;
  team: string;
  incident: string;
}

export interface IncidentReport {
  confidence: "low" | "medium" | "high";
  needs_code_fix: boolean;
  claims: { text: string; citations: { call_hash: string; result_hash: string }[] }[];
}

const tools = new Set([
  "datadog.query_metrics",
  "datadog.search_logs",
  "datadog.get_monitor",
  "sentry.get_issue_details",
  "sentry.list_events",
  "kubernetes.get_pods",
  "kubernetes.get_events",
  "kubernetes.get_logs",
]);

export interface RestrictedGrant extends IncidentScope {
  principalId: string;
  retained: boolean;
  canReadRestricted: boolean;
}

/** Supply a current directory grant for this principal and retained evidence on every read. */
export function canReadIncident(
  scope: IncidentScope,
  principalId: string,
  grant?: RestrictedGrant,
) {
  return !!(
    scope.tenant &&
    scope.team &&
    scope.incident &&
    principalId &&
    grant?.tenant === scope.tenant &&
    grant.team === scope.team &&
    grant.incident === scope.incident &&
    grant.principalId === principalId &&
    grant.retained === true &&
    grant.canReadRestricted === true
  );
}

export interface IncidentEvidence {
  /** Resolve the active run, principal, validated report and current grant from trusted stores. */
  incident(ctx: GateContext): Promise<
    | {
        scope: IncidentScope;
        principalId: string;
        grant: RestrictedGrant;
        report: IncidentReport;
      }
    | undefined
  >;
  /** Read immutable successful calls by digest in the same principal-bound session. */
  call(
    scope: IncidentScope,
    callHash: string,
    ctx: GateContext,
  ): Promise<
    | {
        scope: IncidentScope;
        grant: RestrictedGrant;
        callHash: string;
        resultHash: string;
        tool: string;
        permission: string;
      }
    | undefined
  >;
}

const digest = (s: string) => /^sha256:[0-9a-f]{64}$/.test(s);
const unresolved = { result: "fail", summary: "Incident citations could not be verified" } as const;

export function citationsResolveEvaluator(reader: IncidentEvidence): CacheAwareEvaluator {
  return {
    kinds: ["builtin.citations_resolve"],
    tier: "external",
    cache: "never",
    async evaluate(ctx) {
      try {
        const data = await reader.incident(ctx);
        if (
          !data ||
          !canReadIncident(data.scope, data.principalId, data.grant) ||
          digestOfSync(data.report) !== ctx.change.artifactHash ||
          !data.report.claims.length
        )
          return unresolved;
        for (const claim of data.report.claims) {
          if (!claim.text.trim() || !claim.citations.length) return unresolved;
          for (const citation of claim.citations) {
            ctx.signal.throwIfAborted();
            if (!digest(citation.call_hash) || !digest(citation.result_hash)) return unresolved;
            const call = await reader.call(data.scope, citation.call_hash, ctx);
            if (
              !call ||
              call.scope.tenant !== data.scope.tenant ||
              call.scope.team !== data.scope.team ||
              call.scope.incident !== data.scope.incident ||
              !canReadIncident(data.scope, data.principalId, call.grant) ||
              call.permission !== "read_only" ||
              !tools.has(call.tool) ||
              call.callHash !== citation.call_hash ||
              call.resultHash !== citation.result_hash
            )
              return unresolved;
          }
        }
        return { result: "pass", summary: "All claim citations resolved" };
      } catch {
        return unresolved;
      }
    },
  };
}

export { type HandoffScanner, handoffSecretScanEvaluator } from "./scan.ts";

/** Wire to previewRunbook with the scoped policy and a fresh read-only deployment observation. */
export function runbookDryRunEvaluator(
  preview: (ctx: GateContext) => Promise<{ hash: string } | undefined>,
): CacheAwareEvaluator {
  return {
    kinds: ["builtin.runbook_dry_run"],
    tier: "external",
    cache: "never",
    async evaluate(ctx) {
      try {
        const result = await preview(ctx);
        if (result && digest(result.hash) && result.hash === ctx.change.artifactHash)
          return { result: "pass", summary: "Runbook preview matches the observed deployment" };
      } catch {
        /* Never send restricted deployment details to the gate journal. */
      }
      return { result: "fail", summary: "Runbook preview could not be confirmed" };
    },
  };
}
