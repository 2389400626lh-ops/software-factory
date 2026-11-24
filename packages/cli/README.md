# @agentrail/cli

The `factory` command. Today it has one subcommand, `factory validate` (P0-11, v0). `factory plan`, `factory explain` and `factory simulate` come later (architecture plan §3.1, §3.3).

`factory validate` is **offline**: it reads files, opens no sockets, and starts no agent.

## Usage

```sh
factory validate            # nearest .factory/ at or above the current directory
factory validate path/to/project   # a project directory (uses its .factory/)
factory validate path/to/.factory  # or the .factory directory itself
factory validate --json     # machine-readable report
```

Exit code: `0` when there are no errors (**warnings never fail the run**), `1` when there are errors, `2` when the command line is wrong.

Human output, one line per problem, sorted by file then position:

```
.factory/workflows/dev.issue-to-pr.yaml:12:21  error  unknown gate "no_such_gate": not defined in this workflow's `gates` or in .factory/gates/  [unknown-gate]
```

`--json` prints `{ ok, root, files, problems[], summary, seams }`. Each problem has `severity`, `code` (stable, kebab-case), `message`, `file`, `line`, `column` (1-based, `null` for whole-file problems) and `pointer` (JSON pointer). `seams` says whether each checker is a stub, so a tool can tell that a pass is weak.

### What it checks

| Check                                                                                                                                                                                | Codes                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| YAML syntax, duplicate keys, one document per file                                                                                                                                   | `yaml-syntax`, `duplicate-key`                                                                                                                               |
| Each file against its schema (via the seam)                                                                                                                                          | `schema`, `unknown-kind`, `kind-mismatch`                                                                                                                    |
| `metadata.name` unique per kind (workflows: name@version); name matches file name (warning)                                                                                          | `duplicate-name`, `name-filename-mismatch`                                                                                                                   |
| Stage ids unique within a workflow                                                                                                                                                   | `duplicate-stage-id`                                                                                                                                         |
| `extends:` resolves to a template in `.factory/workflows`, with no cycle                                                                                                             | `extends-invalid`, `extends-cycle`, `extends-unresolved` (warning)                                                                                           |
| Overlays apply cleanly: new gates and stages carry a `kind`; `{ add, remove }` list edits only remove what exists and add what doesn't                                               | `overlay-incomplete`, `overlay-remove-missing`, `overlay-add-duplicate`                                                                                      |
| References resolve: stage → gate / approval policy / profile / runner / `feedback_to` stage, task profile → runner, gate → rubric file, `factory.yaml` → workflow / profile / runner | `unknown-gate`, `unknown-approval`, `unknown-profile`, `unknown-runner`, `unknown-stage`, `unknown-workflow`, `missing-rubric`, `unknown-artifact` (warning) |
| Every CEL expression, through the seam                                                                                                                                               | `cel-error`, `cel-not-type-checked` (warning)                                                                                                                |
| YAML in a directory the validator doesn't read                                                                                                                                       | `unrecognized-file` (warning)                                                                                                                                |
| No `.factory/`, no `factory.yaml`                                                                                                                                                    | `no-factory-dir`, `missing-factory-yaml`                                                                                                                     |

Files are read from `factory.yaml` and `workflows/`, `gates/`, `approvals/`, `profiles/` and `runners/` (any depth). Gates and approval policies can also be defined inline in a workflow's `spec.gates` and `spec.approvals`, as in the plan's §3.2 sketch. References resolve against the workflow's effective (merged) definition plus the standalone files.

Values containing `{{ ... }}` are templates: their references can only be resolved at run time, so they are skipped, but the expression inside is type-checked.

Where each reference and CEL field lives is one table apiece: `SITES` in `src/checks/references.ts` and `FIELDS` in `src/checks/cel.ts`.

## The two seams

Both are interfaces in [`src/seams.ts`](src/seams.ts), with stubs in `src/stubs/`, selected in [`src/defaults.ts`](src/defaults.ts).

```ts
interface SchemaValidator {
  name: string;
  stub: boolean;
  validate(kind: Kind, doc: unknown): SchemaIssue[]; // [] = valid
}
interface SchemaIssue {
  path: string /* JSON pointer */;
  message: string;
  at?: "key" | "value";
}

interface CelChecker {
  name: string;
  stub: boolean;
  check(req: { expression: string; site: CelSite; expect: "bool" | "any" }): CelCheckResult;
}
type CelCheckResult =
  | { ok: true; typeChecked: boolean; type?: string }
  | { ok: false; message: string; offset?: number };
```

`CelSite` is `risk-classify | stage-when | condition | template`. It tells the checker which variables (`work`, `change`, `risk`, `run`) are in scope.

Stubs:

- **Schema stub**: the document is a mapping with `apiVersion: factory/v1beta1`, a `metadata.name`, a `spec`; for workflows, `spec.stages` is a list of mappings with a string `id` and a known stage `kind`. Nothing else.
- **CEL stub**: the expression is a non-empty string. It returns `typeChecked: false`, which the CLI reports as the warning `not type-checked yet`.

Whenever a stub is in use, the human output ends with a note saying so.

### Switching to the real implementations

Everything below happens in `src/defaults.ts` (plus two small adapter files); no check code changes.

**P0-01 (schemas), `@agentrail/contracts`**

1. Add `"@agentrail/contracts": "workspace:*"` to this package's `dependencies`.
2. Add `src/adapters/schemas.ts` that wraps `validate(kind, doc)`. P0-01's return shape wasn't written when this was built, so this assumes Ajv-style errors:

   ```ts
   import { validate } from "@agentrail/contracts";
   export const contractsSchemaValidator: SchemaValidator = {
     name: "contracts v1beta1", stub: false,
     validate: (kind, doc) =>
       validate(kind, doc).errors?.map((e) => ({
         path: e.instancePath,            // for additionalProperties, append the property name and set at: "key"
         message: e.message ?? "invalid",
       })) ?? [],
   };
   ```
3. In `defaults.ts`, return `contractsSchemaValidator` instead of `stubSchemaValidator`.
4. Check the kind names. The CLI uses `Factory`, `WorkflowTemplate`, `Gate`, `ApprovalPolicy`, `TaskProfile`, `Runner` (the `Kind` union in `src/seams.ts`). If P0-01 names them differently, change that union and the `DIR_KINDS` map in `src/workspace.ts`.
5. Delete `src/stubs/schema-validator.ts` once nothing imports it, and regenerate the goldens (below).

**P0-10 (CEL), `@agentrail/cel`**

1. Add `"@agentrail/cel": "workspace:*"` to `dependencies`.
2. Add `src/adapters/cel.ts` that maps `site` to a typed environment and calls `compile(expr, env)`:

   ```ts
   import { compile } from "@agentrail/cel";
   export const typedCelChecker: CelChecker = {
     name: "cel (typed)", stub: false,
     check: ({ expression, site, expect }) => {
       const r = compile(expression, envFor(site));   // envFor: work/change always; risk, run per site
       if (!r.ok) return { ok: false, message: r.error.message, offset: r.error.offset };
       if (expect === "bool" && r.type !== "bool") return { ok: false, message: `must evaluate to bool, not ${r.type}` };
       return { ok: true, typeChecked: true, type: r.type };
     },
   };
   ```
3. In `defaults.ts`, return it instead of `stubCelChecker`.
4. The compiled checker must be synchronous (the seam is). If `compile` turns out to be async (a Wasm backend may be), make `CelChecker.check` return a promise and `await` it in `src/checks/cel.ts`; that is the only caller.

**Then:** regenerate and read the goldens, and add P0-01's examples and invalid fixtures as new directories under `test/fixtures/`:

```sh
UPDATE_GOLDEN=1 bun run test     # rewrites expected.txt / expected.json in every fixture
git diff packages/cli/test       # read it: stub warnings disappear, real schema messages appear
```

`test/seams.test.ts` already proves the swap works with fake implementations; leave it.

## Tests

- `test/golden.test.ts`: every directory in `test/fixtures/` is a project. `expected.txt` and `expected.json` beside its `.factory/` are the exact output. Fixtures listed in the `clean` set at the top of the file must exit 0; every other must exit 1.
- `test/seams.test.ts`: swapping the seams, JSON-pointer-to-line mapping, exit codes, upward search of `.factory`.
- Both run under Vitest (Node 24) and `bun test`, via the root `bun run check`.

Fixtures are excluded from Biome by `packages/cli/biome.json`, since some are broken YAML on purpose.

## The compiled binary

```sh
cd packages/cli
bun run build    # dist/factory: one executable for this platform (dist/ is git-ignored)
bun run smoke    # builds it, runs it on fixtures, compares with the golden files
```

`smoke` is a script, not a test, so `bun run check` stays fast. Wire `bun run --cwd packages/cli smoke` into CI (P0-13).

On macOS the build script signs the binary again with an ad-hoc signature (`codesign --sign -`). Bun's own linker signature gets the binary killed on exec (exit 137) on the macOS build this was developed on. Cross-compiling for other platforms is P0-09's question.

## Open questions

Decided here to keep going; please confirm or correct.

1. **`factory.yaml` has `kind: Factory`.** The plan doesn't say. The stub requires `apiVersion` and `kind` on every file, `metadata` only when present on `Factory`, and `spec` on everything except `Factory`. Follow P0-01.
2. **Approval policies in `.factory/approvals/*.yaml`.** The plan's §3.1 layout has no such directory (its approvals are inline under `spec.approvals`), but the P0-11 brief lists approval policies as files. Both are supported.
3. **Overlays and the schema.** A template with `extends:` is a partial document (new gates need a `kind`, but an overridden gate may carry only `run`). The CLI validates each file against the schema as written, so P0-01's `WorkflowTemplate` schema must accept a partial `spec` when `extends` is present (or offer an overlay kind). Otherwise the CLI would have to validate the merged document and map errors back to source lines.
4. **Pack templates are invisible offline.** `extends: dev.issue-to-pr@7` resolves only against `.factory/workflows/`. Packs are pinned in `factory.lock` and installed elsewhere. An unresolved base is a warning (`extends-unresolved`), and for that workflow the references that could come from the base (gates, approvals, stages, artifacts) are not checked. Profile and runner references still are.
5. **`extends: name` with no version** picks the highest local version.
6. **Overlay edits.** An overlay stage with the same `id` as a base stage patches it (maps merge, scalars and plain lists replace). `{ add: [...], remove: [...] }` edits a list (the plan shows `gates: { add: [visual] }`). A stage with a new `id` is appended. There is no syntax to delete a whole stage or gate; the plan doesn't define one.
7. **Team-policy floors (§3.3, "validate rejects a repo config that loosens a floor")** are not checked. Floors live on the coordinator, which `validate` doesn't talk to. They need a floor file as input; Phase 2.
8. **CEL fields and sites.** Which fields hold CEL isn't fixed until P0-01. For now: `when` anywhere, a policy gate's `expression`, and every `{{ ... }}`. The `site` passed to the checker is a guess at the scopes: `risk.classify[].when` sees `work` and `change`; stage `when` also sees `risk` and `run`.
9. **Reference sites in `factory.yaml`.** Any `workflow`, `profile` or `runner` key (at any depth) is treated as a reference. That is a guess; narrow it when P0-01 defines intake and routing.
10. **`spec.approvals.*.binds_to` → `spec.artifacts`** is a warning, because the plan's own sketch uses outputs (`spec`, `triage`) that its `artifacts` block doesn't declare.
11. **Positions inside templates and CEL.** Problems point at the start of the YAML value, not at the character inside the expression. A CEL offset is quoted in the message.
12. **Not read yet:** `factory.lock`, `policy/protected-paths.txt` and rubric contents. Only the rubric's existence is checked.
13. **Dependency:** `yaml` 2.8.1 (ISC, by Eemeli Aro) for parsing with source positions. It is installed from npm, not copied, so `THIRD_PARTY.md` has no entry. `bun.lock` needs regenerating (see the report).
