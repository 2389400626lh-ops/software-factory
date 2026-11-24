export type Provider = "anthropic" | "openai";

/** Limits for one run. Tokens count input, cache and output tokens together. */
export interface Budget {
  maxTokens: number;
  maxRequests?: number;
  /** Needs a price for every model the run may use; a model without a price is refused. */
  maxUsd?: number;
}

/** What a run may do through the proxy. The control plane issues one per run. */
export interface RunGrant {
  runId: string;
  providers: Provider[];
  /** Exact model ids, or a prefix ending in `*` (for example `claude-haiku-*`). */
  models: string[];
  budget: Budget;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export interface Price {
  inputUsdPerMTok: number;
  outputUsdPerMTok: number;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** Cache creation and cache read tokens (Anthropic). OpenAI includes these in input. */
  cacheTokens: number;
}

export type Outcome =
  | "ok"
  | "cut_budget"
  | "client_closed"
  | "upstream_error"
  | "refused_auth"
  | "refused_provider"
  | "refused_path"
  | "refused_model"
  | "refused_budget"
  | "refused_body"
  | "refused_unconfigured";

/**
 * Where a charged usage figure came from.
 * - `reported`: the provider's own final count for the response.
 * - `reserved`: the provider did not report a final count for work it did (or may have done),
 *   so the request's reserved worst case was charged in its place.
 */
export type UsageBasis = "reported" | "reserved";

/** One line of the usage log. Never holds a token or a key. */
export interface UsageRecord {
  ts: number;
  runId: string | null;
  provider: Provider | null;
  model: string | null;
  path: string;
  status: number;
  outcome: Outcome;
  streamed: boolean;
  /** What the run was charged for this request. */
  usage: Usage;
  usageBasis: UsageBasis;
  durationMs: number;
}

export interface RunUsageSummary {
  runId: string;
  requests: number;
  tokens: number;
  usd: number;
  revoked: boolean;
  expiresAt: number;
}
