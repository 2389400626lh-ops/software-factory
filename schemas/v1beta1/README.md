# factory/v1beta1 schemas

JSON Schema 2020-12 for the factory's config documents, events and UI read models. These files
are the source of truth. The TypeScript types in `packages/contracts/src/generated/` are
generated from them (`bun run gen` in `packages/contracts`).

The rules for naming, compatibility and deprecation are in
[ADR-0009](../../docs/decisions/0009-schema-versioning.md). Valid documents are in
[`examples/`](../../examples/). Invalid ones are in [`fixtures/invalid/`](fixtures/invalid/).

## Files

| File | Root type | What it describes |
| --- | --- | --- |
| `factory.schema.json` | `Factory` | `factory.yaml`: intake, pools, routing, defaults, budgets |
| `workflow-template.schema.json` | `WorkflowTemplate` | A workflow, or an overlay on one (`extends:`) |
| `stage.schema.json` | `Stage` | The nine stage kinds, and stage patches for overlays |
| `gate.schema.json` | `Gate` | A reusable gate. `GateSpec` is the gate itself: kind, enforcement, result |
| `approval-policy.schema.json` | `ApprovalPolicy` | A reusable approval policy. `ApprovalPolicySpec` is the policy itself |
| `runner.schema.json` | `Runner` | A sandbox profile |
| `pool.schema.json` | `Pool` | A group of workers and sandbox providers |
| `task-profile.schema.json` | `TaskProfile` | The resources an agent gets for a kind of task |
| `work-item.schema.json` | `WorkItem` | A unit of requested work |
| `artifact-manifest.schema.json` | `ArtifactManifest` | The record of one immutable, content-hashed artifact |
| `event-envelope.schema.json` | `EventEnvelope` | The envelope of every event. Mirrors `packages/contracts/src/envelope.ts` |
| `events.schema.json` | `FactoryEvent` | The event catalog: one schema per event type, selected by `type` |
| `inbox-item.schema.json` | `InboxItem` | Read model: one row of the Inbox |
| `run-summary.schema.json` | `RunSummary` | Read model: a run header, with its live fanout if it has one |
| `evidence-card.schema.json` | `EvidenceCard` | Read model: what a person sees before deciding |
| `ledger-entry.schema.json` | `LedgerEntry` | Record: one finished run or verification in the run ledger (packages/ledger) |
| `user.schema.json` | `User` | Record: a person in the coordinator's directory, their roles and identities; also `Group` and `Directory` (ADR-0015), and the spend scopes budgets are kept in |
| `team-policy.schema.json` | `TeamPolicy` | Team policy, kept on the coordinator and never in a repository: floors, what the team allows, a team-wide budget (ADR-0019) |
| `common.schema.json` | — | Definitions the others share |

## Conventions

- **Closed objects.** An unknown field is an error, never ignored.
- **Tagged unions** are an `allOf` of `{ "if": { tag is X }, "then": { "$ref": branch } }`. A
  validator then reports errors from the one branch that matched. Each branch is a closed
  object that repeats the tag as a `const`.
- **Config keys are snake_case; runtime record fields are camelCase.** Enum values are
  snake_case everywhere.
- **Every named thing is a `$defs` entry** with a PascalCase key, unique across all files. The
  key is the TypeScript type name.
- **Three annotations** mark what a schema can't check. Validators must be told about them:
  - `format: "cel"`: the string is a CEL expression.
  - `format: "cel-template"`: the string may contain `{{ <CEL> }}`.
  - `x-ref: "<target>"`: the string names another object, such as a gate or a stage.
- **`x-ts-type`** gives the TypeScript type for a string whose `pattern` is more precise than
  `string`. It does not affect validation.

## Validating

```ts
import { validate } from "@agentrail/contracts";

const result = validate("WorkflowTemplate", parsedYaml);
if (!result.ok) {
  for (const error of result.errors) {
    console.error(`${error.pointer}: ${error.message} (${error.keyword})`);
  }
}
```

This is the structural check only. Type-checking CEL, resolving references and applying
`extends` belong to `factory validate`.

## Invalid fixtures

Each `fixtures/invalid/<name>.yaml` holds one document with one mistake, described in its first
line. Its sidecar `<name>.expect.json` says which schema to check it against and which error must
be reported:

```json
{
  "kind": "WorkflowTemplate",
  "why": "An approval stage that names no approval policy.",
  "error": {
    "pointer": "/spec/stages/1",
    "keyword": "required",
    "params": { "missingProperty": "policy" }
  }
}
```

- `kind` is a kind `validate` accepts: a document kind, or `Event`, `ArtifactManifest`,
  `InboxItem` and so on.
- `pointer` is the JSON Pointer of the offending value. For a missing or unknown field it is
  the object that should or should not have it, and `params` names the field.
- `keyword` is the JSON Schema keyword that fails.
- `params`, when present, must match the error's details.

Other errors may be reported too. The fixture passes when the named one is among them.
