# @agentrail/model-proxy

Per-run model API proxy for the software factory (Anthropic and OpenAI). Holds the real vendor API keys in memory outside the sandbox, swaps per-run `sfrun_` tokens for the real key on allowed model endpoints, counts reported (or reserved worst-case) token and dollar usage, and enforces per-run token, request, and dollar caps.

## One price table (`factory up --prices <file>`)

The factory ships **no built-in prices**. Model list prices change frequently, and a stale or guessed price is worse than none. To enforce `max_cost_usd` budgets in the model proxy and populate list-price fallbacks in `@agentrail/budgets`, pass a JSON price file with `factory up --agents --prices <file>`.

### File format

The file is a JSON object mapping either an exact model id (`anthropic/claude-sonnet-5-5`, `gpt-6.2`) or a prefix wildcard ending in `*` (`anthropic/claude-sonnet-*`, `openai/gpt-*`, `*`) to USD per million tokens:

- `inputPerMTok` *(required)*: non-negative finite number, USD per 1,000,000 input tokens.
- `outputPerMTok` *(required)*: non-negative finite number, USD per 1,000,000 output tokens.
- `cacheReadPerMTok` *(optional)*: non-negative finite number, USD per 1,000,000 cache-read tokens (defaults to `inputPerMTok`).
- `cacheWritePerMTok` *(optional)*: non-negative finite number, USD per 1,000,000 cache-write tokens (defaults to `inputPerMTok`).

Example (**illustrative numbers only — copy current list prices from your provider before use**):

```json
{
  "anthropic/claude-sonnet-*": {
    "inputPerMTok": 1.0,
    "outputPerMTok": 5.0,
    "cacheReadPerMTok": 0.1,
    "cacheWritePerMTok": 1.25
  },
  "anthropic/claude-haiku-*": {
    "inputPerMTok": 0.5,
    "outputPerMTok": 2.0,
    "cacheReadPerMTok": 0.05,
    "cacheWritePerMTok": 0.6
  },
  "openai/gpt-example": {
    "inputPerMTok": 2.0,
    "outputPerMTok": 8.0
  }
}
```

### Matching rules

When a request arrives on `/<provider>/...` with body `model`, `priceFor` qualifies bare model ids as `<provider>/<model>` and checks in order:

1. Exact match on `<provider>/<model>`.
2. Exact match on bare `<model>`.
3. Longest prefix wildcard matching `<provider>/<model>` (e.g. `anthropic/claude-sonnet-*` beats `anthropic/*`, which beats `*`).
4. Longest bare prefix wildcard (no `/`, e.g. `claude-sonnet-*`).

When `provider` is unknown (such as static startup checks or `@agentrail/budgets`), a bare model id also matches a unique `vendor/<model>` exact key or unique longest `vendor/<prefix>*` key with a non-empty `<prefix>`.

The file is validated at startup with `loadPriceTableFile` / `parsePriceTable`: invalid JSON, non-object entries, unknown fields, mid-string wildcards, malformed `vendor/model` keys, missing required fields, and negative or non-finite numbers fail startup with a clear error listing every problem.

## Decision: fail-open on dollars when a model has no price

When a workflow sets `max_cost_usd` and a model it uses has no entry in the price table (or no `--prices` file was supplied):

- **`factory up` warns loudly once at startup**, naming the affected workflows and unpriced models.
- **Dollar enforcement fails open for unpriced models**, while **the per-run token cap (`maxTokens`, default 50,000,000 tokens) stays enforced** so runs remain bounded. Any model in the same run that *does* have a price still enforces `max_cost_usd`.
- If a harness requests an unpriced model at runtime that was not declared statically in `.factory/`, the proxy warns once per distinct model and keeps enforcing `maxTokens`.

In `RunRegistry`, this is controlled by `RegistryOptions.unpricedModel`:

- `"refuse"` *(default on `RunRegistry`)*: fails closed with HTTP 402 (`budget_exceeded`) when `maxUsd` is set and a model has no price.
- `"allow"` *(used by `factory up` via `startModelProxy`)*: fails open on dollars for unpriced models, calls `onUnpricedModel` once per model, and keeps `maxTokens` and `maxRequests` enforced.

## Verification

```sh
source ~/.nvm/nvm.sh && nvm use
bun run test packages/model-proxy
bun test packages/model-proxy
```
