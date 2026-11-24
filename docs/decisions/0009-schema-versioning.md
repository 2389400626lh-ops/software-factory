# ADR-0009: Schema versioning and compatibility

- **Status:** proposed
- **Date:** 2026-11-24
- **Task:** P0-01 · **Author:** task agent (Claude Fable 5.2)
- **Plan sections:** docs/architecture-plan.md §2, §3, §4, §4.1, §5.2, §5.5, §5.7, §5.8, §5.10, §5.12

## Question

How are the factory's config documents, events and read models named, identified and versioned? What may change between `v1beta1` and `v1`, how does a run pin the template it started with, and how do we retire something?

## Options considered

| Choice | Option | For | Against |
| ------ | ------ | --- | ------- |
| `apiVersion` | **`factory/v1beta1`** | It is what the plan writes (§3.2). Short | Not qualified by a domain, so it can't be told apart from another project's `factory` group |
| | `factory.agentrail.dev/v1beta1` | Kubernetes style, globally unique | Longer in every file. Ties documents to a domain we haven't confirmed |
| Schema `$id` | **`https://schemas.agentrail.dev/factory/v1beta1/<name>.schema.json`** | Relative `$ref`s between files work. Editors can fetch it once it is hosted | The domain is not confirmed (see Not verified) |
| | A GitHub raw URL at the `v1beta1` tag | Resolves as soon as the repo is public | Ties a permanent identifier to one host and one tag name |
| | `urn:agentrail:factory:v1beta1:<name>` | Needs no domain | Relative `$ref`s don't resolve against a URN, and editors can't fetch it |
| Version scope | **One version for the whole schema set** | One thing to pin, one directory, one tag | A break in one kind bumps all of them |
| | A version per kind | Kinds evolve separately | Kinds refer to each other (a workflow embeds stages, gates and approvals), so the matrix of valid combinations grows quickly |
| Event evolution | **`typeVersion` per event type, upgraded on read** | The envelope already has the field. History is never rewritten | Needs an upgrade function per old version |
| | A new type name per change (`run.created.v2`) | No upgrade functions | Every reader has to handle every name forever |
| What a run pins | **Name, version and digest of the effective template** | The digest proves what ran. The version is what people read | Needs one canonical form to hash |
| | Version only | Simple | A template edited without a version bump would change under a running run |
| Unions in the schemas | **`allOf` of `if`/`then` branches on a tag** | Plain 2020-12. A validator reports only the branch that matched | TypeScript generators ignore `if`/`then` |
| | `oneOf` | Every type generator understands it | A mistake in one branch reports errors from all nine |
| | `oneOf` plus Ajv's `discriminator` | Good errors in Ajv | Not standard, so other validators give the noisy errors |
| TypeScript types | **Our own generator (about 500 lines)** | One named type per definition, imports instead of copies, real discriminated unions from the `if`/`then` convention, no new dependency | It handles only the subset of JSON Schema we use |
| | `json-schema-to-typescript` | Widely used | Ignores `if`/`then`, so unions would be lost. Copies shared definitions into every file |

## Evidence

Run from the repo root, after `source ~/.nvm/nvm.sh && nvm use && bun install`:

| Command | Result |
| ------- | ------ |
| `bun run check` | Passes: lint, typecheck, 108 contract tests on Node 24 (Vitest), the same 108 on Bun |
| `bunx vitest run packages/contracts` | 7 files, 108 tests pass |
| `bun test packages/contracts` | 108 pass, 0 fail |
| `cd packages/contracts && bun run gen:check` | "Generated types are up to date (17 files)" |
| `cd packages/contracts && node scripts/gen.ts --check` | Same, on Node 24 |

What the tests show:

- **16 schema files, 283 named definitions, 49 event types.** Every one compiles under Ajv 2020 in strict mode. Every `$ref` resolves.
- **27 example files** validate, holding 7 workflow templates, 82 events (every event type at least once), 10 Inbox items (every kind) and every stage kind. References between the examples resolve: gates, approvals, artifacts, profiles, runners, pools.
- **59 invalid fixtures** are each rejected with the JSON pointer and keyword named in the fixture's `.expect.json`. 52 of the 59 produce exactly one error, which is what the tagged-union convention buys.
- **The envelope schema matches `envelope.ts`.** Two functions in `test/envelope-schema.test.ts` compile only while the generated type and the hand-written type are assignable to each other. A property test (fast-check, 500 runs) shows the schema's event-id pattern accepts exactly what `parseEventId` accepts.
- **The schemas work with no file system.** A Bun-compiled binary that imports `@agentrail/contracts`, run from an empty directory, loaded all 16 schemas and validated a document. See Not verified for the catch.

## Decision

**GO.** Freeze the rules below with the schemas at the end of Phase 0.

### 1. Naming

- **`apiVersion: factory/v1beta1`** on every config document. `kind` is PascalCase: `Factory`, `WorkflowTemplate`, `Gate`, `ApprovalPolicy`, `Runner`, `Pool`, `TaskProfile`.
- **Config keys are snake_case** (`binds_to`, `max_cost_usd`), as the plan writes them. **Runtime record fields are camelCase** (`artifactHash`, `occurredAt`), following `envelope.ts`. Runtime records are events, manifests, work items and read models. **Enum values are snake_case everywhere.** A test enforces the first two.
- **Three kinds of name:**
  - *Identifiers* (`^[a-z][a-z0-9_]*$`): stage ids, gate names, approval policy names, artifact names. CEL expressions refer to them, so they must be valid CEL identifiers. A stage called `open-pr` is rejected.
  - *Names* (lowercase, with `.`, `-`, `_`): workflows, profiles, runners, pools.
  - *Dotted names* (`github.merge_pull_request`): things a pack contributes, such as effectors and intake source types.
- **Event types** are `<noun>.<past_tense_verb>`, such as `approval.decided`.
- **Three annotations mark what the schema cannot check.** `factory validate` (P0-11) acts on them:
  - `format: "cel"`: the whole string is a CEL expression.
  - `format: "cel-template"`: the string may contain `{{ <CEL> }}`.
  - `x-ref: "<target>"`: the string names a stage, gate, approval, artifact, output, profile, runner, pool, workflow, effector or rubric.

### 2. Schema identity

- `$id` is `https://schemas.agentrail.dev/factory/v1beta1/<name>.schema.json`. The file lives at `schemas/v1beta1/<name>.schema.json`.
- An `$id` is an identifier. Nothing fetches it: the CLI bundles the schemas.
- A published schema file is never moved or renamed.

### 3. Compatibility

**Inside `v1beta1`, after the freeze, only additive changes:**

| Allowed | Not allowed |
| ------- | ----------- |
| A new optional field | Removing or renaming a field |
| A new kind, stage kind, gate kind or event type | Making an optional field required |
| A new enum value in a config document | Narrowing a pattern, a range or an enum |
| A looser pattern or range | Changing what an existing field or value means |
| A new `$defs` entry | Changing a default |

- Every change is listed in `schemas/v1beta1/CHANGELOG.md` (created with the first change).
- **Config objects are closed.** An unknown field is an error, so a typo such as `enforcment` can't silently turn a gate off. The cost: a document that uses a newer field needs a factory that knows it. That is the intended direction of failure.
- **A breaking change before `v1` is a new version**, `v1beta2`: a new directory, new `$id`s and a new `apiVersion`. The factory reads both and converts the older one when it loads it. `factory migrate` rewrites the files.
- **`v1` is the last beta, promoted.**
  - Every document valid under the last beta converts to `v1` mechanically and without loss.
  - A factory that serves `v1` keeps reading `v1beta1` for at least two minor releases and six months.

**Events are held to a stricter rule, because the log is kept forever and peers read each other's events:**

- An event type is never removed or renamed. A payload field is never removed, retyped or given a new meaning.
- A new optional payload field does not change `typeVersion`.
- Anything else raises that type's `typeVersion`. That includes a new required field and a new value in an enum that readers switch on, such as a run status or a blocked reason. The reader upgrades older versions when it reads them. Stored events are never rewritten.
- The catalog keeps every (type, typeVersion) pair that was ever written.

**Read models** (`InboxItem`, `RunSummary`, `EvidenceCard`) are projections that can be rebuilt, not stored history. They follow the additive rule inside a version, and a break needs only a new schema version.

### 4. How a run pins its template

- `run.created` records `template: { name, version, digest }` and `configDigest`. Both are fixed for the life of the run.
- `digest` is the SHA-256 of the **effective** template: the document after `extends` and every config layer are applied, in canonical JSON. `configDigest` covers the rest of the effective config the same way.
- The effective template is stored in the blob store under that digest. So a run can always read exactly what it started with, whatever has happened to the repo since.
- `metadata.version` is what people read and what `extends: name@version` pins. It must increase whenever the digest changes. `factory apply` should refuse a template whose digest changed under the same version.
- `extends` requires the `@version`. An unpinned `extends` is rejected by the schema.

### 5. Deprecation

- A field, kind or enum value is deprecated with the standard `deprecated: true` annotation, and a description that names the replacement. `factory validate` warns and does not fail.
- A deprecated item keeps working for as long as its `apiVersion` is served. It is removed only in the next `apiVersion`, and the converter handles it.
- A deprecated `apiVersion` is served for at least two minor releases and six months after its successor ships. `factory validate` warns on every document that still uses it.
- A deprecated event type is no longer written. It stays in the catalog and stays readable.

### 6. Overlays (`extends:`)

- A document with `extends` is validated as an overlay, in which every section is optional:
  - `gates`, `approvals` and `artifacts` merge by key.
  - Stages merge by `id`.
  - A list field takes either a whole list, which replaces the inherited one, or `{ add: [...], remove: [...] }`.
- An overlay entry **with** `kind` (a gate or a stage) is a complete replacement or addition, and is checked in full. An entry **without** `kind` is a patch.
- Validation is in two steps. The schema checks the overlay's shape. P0-11 then merges it and validates the result as a complete `WorkflowDefinition`. Floors (§3.3: a later layer may tighten but never loosen) are checked on the merged result, not by the schema.

## Consequences

- **`packages/contracts` gains two runtime dependencies:** `ajv` and `ajv-formats`. Both are MIT.
- **`bun run gen` must be rerun after any schema change.** `test/generated.test.ts` fails otherwise, and `bun run gen:check` does the same in CI.
- **P0-11** must implement the overlay merge, reference resolution from `x-ref`, CEL checks from the two formats, and the digest in decision 4.
- **P0-12** gets typed events: `FactoryEvent` narrows on `type` to an `EventEnvelope` with a typed payload. Some invariants are already in the catalog and need no reducer code to reject:
  - only an effector moves a run to `applying`, and only from `approved`
  - a run in `applying` can't be canceled
  - a final status has no way out
  - a waiting status must name an owner and a deadline
  - an agent can't write a status change, a gate result or an approval decision
  - only a `soft_mandatory` gate can be waived
- **P0-16b** can replace its local view-model types with `InboxItem`, `RunSummary` and `EvidenceCard` from `@agentrail/contracts`. `examples/read-models/` holds the mockup's data in that shape.
- **Changes for the architecture plan:**
  - §3.1 gains `.factory/approvals/` for reusable approval policies.
  - The §4.1 sketch needs `enforcement` on `aa_noise`.
  - The §3.2 sketch needs `triage` and `spec` declared under `artifacts`, and a `spec_review` approval policy.

## Not verified

- **The `$id` domain.** I could not confirm that `schemas.agentrail.dev` is ours. If it is not, the base URL is one constant in `packages/contracts/src/schemas.ts` and one prefix in the 16 schema files. Change it before the freeze, never after.
- **CEL.** No expression in the examples has been parsed or type-checked. P0-10 and P0-11 do that. The examples use the names the plan uses (`work`, `change`, `risk`, `run`, `params`, `loop`, `runner`, artifact names), which may not all be in P0-10's typed environment.
- **Fit with P0-12.** It had no code to compare against when this was written. The catalog is derived from the plan, not from the reducer's needs.
- **Fit with P0-16b, in part.** I compared the read models with the local types in its uncommitted worktree (`apps/web/src/model/types.ts`) and added the fields it used that were missing. I did not build its app against the generated types. Three differences remain for it to adapt:
  - Its `EvidenceCard` is one gate's result. Here that is a `GateRow`, and `EvidenceCard` is the whole decision view.
  - Its timestamps are epoch milliseconds. Here they are RFC 3339 strings.
  - Its timeline, trace and run-detail types have no schema yet.
- **Other validators.** The schemas use only standard 2020-12 keywords plus the annotations above, but only Ajv has run them. No Go validator has been tried, and no Go types were generated for `factory-net`.
- **The compiled binary, in part.** On this machine (macOS, Bun 1.2.15) every Bun-compiled binary was killed at start (exit 137), including one that only prints "hello". After `codesign --force --sign -` the probe ran and validated correctly. So the bundling is verified. The signing problem belongs to P0-09.
- **The canonical form for digests.** Decision 4 needs one. RFC 8785 (JCS) is the obvious candidate. Nothing here implements it.
- **Editor support.** A `# yaml-language-server: $schema=…` line can't resolve the `$id`s until they are hosted.

## Open questions

Each is a place where the plan was silent or its sketches disagreed. The schemas take the first position; the alternative is noted so the lead can overrule it before the freeze.

**Gates**

1. **`enforcement` is required on every gate.** The plan says new gates start in `shadow` and also that gates fail closed, so either default would surprise someone. The §4.1 sketch omits it on `aa_noise`.
2. **Built-in gate parameters.** The eight built-ins the plan specifies take flat parameters, as in the plan (`max_files: 20`). Any other `builtin.<name>` is a pack's, and takes its parameters under `with:`, which the pack checks. The alternative is flat parameters for all, which would mean an open object and no typo detection.
3. **A `policy` gate is CEL only** (`pass_when`). Rego runs as a `command` gate through `conftest`, as §5.5 says. §2.2 reads as if `policy` covered both.

**Workflows and stages**

4. **`params` holds the declared parameters with their defaults**, as the §4.1 sketch writes them. There is no separate parameter schema. A run may override only declared keys.
5. **Overlays can't add or remove a stage.** They can patch or replace one by id, and skip one with `when: "false"`. Inserting a stage needs a placement syntax the plan doesn't give. It can be added later without breaking anything.
6. **An agent stage must list `outputs`, and each must be declared in `spec.artifacts`.** `profile` is optional. When it is omitted, the profile is chosen by `match`.
7. **Limits accept both `max_minutes` and `max_hours`**, because the sketches use both. Giving both is rejected. One `max_wall_clock: 8h` would be cleaner.
8. **`permissions` has two values:** `read_only` and `workspace_write`. The plan names only the first.
9. **Risk rules:** every rule is evaluated and the highest matching tier wins. The alternative is first match.
10. **A `wait` stage** has exactly one of `for`, `until` or `event`. The last two require a `timeout`. The plan has no example of one.
11. **What a failed gate does, by stage kind.** A `gate` stage's `on_fail` is `block`, `no_op` or `fail`. A `verify_live` stage's is `rollback` or `block`. An agent stage keeps the plan's `on_gate_fail: { feedback_to }`.
12. **A `fanout` is either** `width` plus `select`, **or** `partitions` plus `integrate`. `integrate` is a field of the fanout, not a tenth stage kind.

**factory.yaml and profiles**

13. **Routing needs exactly one `default` entry.** The schema can't check that it is last.
14. **Reusable approval policies live in `.factory/approvals/`.** §3.1 doesn't list that directory.
15. **A TaskProfile models only the ARR bundle.** The git catalog backend (§5.7) isn't modeled.

**Events and records**

16. **One `run.status_changed` event carries every transition**, with `from`, `to` and `reason`. The alternative is one event type per status. The single event keeps "status plus a machine-readable reason" in one place. Only the coordinator, a user or an effector may write it.
17. **Run and work item ids are `r_…` and `w_…`**, as the plan writes them. Other ids are opaque.
18. **`stream` and `hlc` are opaque strings in the envelope**, as in `envelope.ts`. The catalog doesn't constrain which stream an event type belongs to.
19. **An idempotency key is `<run>:<stage>:<attempt>:<effect>`**, checked only for that four-part shape. How the stage part encodes a loop iteration or a fanout branch is P0-02's to define.
20. **`RunSummary` is the run's read model.** §5.8 uses the same name for a context record. They may turn out to be the same thing or need two names.

**Left out, to be added later as new kinds:** the team policy layer (§3.3 layer 2), `factory.lock`, the context records of §5.8, path reservations, and the worker protocol.
