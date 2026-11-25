# @agentrail/cel

The factory's offline CEL checker and evaluator. This workspace exports TypeScript and ships a
cel-go WASI reactor. Node 24 loads the asset beside the source. Bun embeds it in a compiled
binary. Both initialize it on the first call, with no subprocess, network, or Go toolchain at
runtime.

```ts
import { compile, evaluate } from "@agentrail/cel";

const checked = compile("ci95.lower >= 1.0 + params.min_effect");
if (checked.ok) {
  const decision = evaluate(checked.program, {
    ci95: { lower: 1.07 },
    params: { min_effect: 0.05 },
  });
  // { ok: true, value: true }
}
```

- `compile` defaults to the factory variables and expects a boolean. Supply
  `{ variables, expect }` for an exact set of declarations and a different expected type.
  Declarations use CEL scalar names, `"dyn"`, `[item]` for a list, `["map", value]` for
  a string-keyed map, and a field map for a record. Use `["record", fields, additional]`
  for a record with typed named fields and a fallback type for extra fields accessed by
  member selection. For an extra key that cannot be written as a CEL identifier, use
  `dyn(record)["key-with-dash"]`.
- Compile failures include all available parser or checker diagnostics. Lines and Unicode
  code-point columns are one-based. Offsets are zero-based UTF-16 indices into the expression.
- `evaluate` takes JSON bindings. Declared integers must be safe JavaScript integers.
  Absent fields are observable with `has()` and produce an error when read directly. Errors
  return `ok: false` so mandatory-gate callers can fail closed.
- CEL integer results are `bigint`. Lists and maps become arrays and read-only maps.
  Protobuf-valued results carry a type tag and JSON value. Map results have a stable iteration
  order. Comprehensions are restricted to statically typed lists, including `list(dyn)`.
  Engine time and randomness are unavailable to expressions. Pass an explicit time binding
  when a policy needs one.
- Source is bounded to 4,096 code points with AST limits, each JSON request and encoded result
  to 256 KiB, binding depth to 64, and evaluation to 10,000 cel-go cost units. Calls on `dyn`
  operands cost what the overload their values select costs when typed (concatenating strings
  or bytes, ordering them, `in` over a list, conversions, `startsWith`, `contains`,
  `matches`): cel-go dispatches those at run time and would otherwise charge 1 per call
  (`go/cel-wasm/budget`). The synchronous
  API budgets CEL operations. A caller that needs a wall-clock timeout must run the evaluation
  in an interruptible worker or process.

The synchronous `checkExpression` function is the CLI's `CelChecker.check`. `factory validate`
passes it the exact `variables` in scope at each expression (see packages/cli's README,
"CEL scopes"). Without them it falls back to a fixed table per site.

## Where declarations come from

`src/declare.ts` builds declarations from what a factory definition already says about its
data. It produces a `CelShape`, which can say `dyn` where the source leaves a type open, and
`toDeclaration` / `toVariables` turn shapes into engine declarations.

**From a JSON Schema** (`fromJsonSchema`), for artifacts (their `schema`) and the work item
(`work-item.schema.json`). `$ref`s resolve across the schema files passed in. A `$ref` expands
inside itself at most twice (`node.parent.parent` is typed, `node.parent.parent.parent` is
`dyn`), and one schema expands into at most 2,048 shapes before further objects and arrays are
`dyn`, so a recursive or heavily shared schema stays a declaration a request can carry.

| JSON Schema | CEL |
| --- | --- |
| `string`, with any `pattern`, `format` or `enum` | `string` |
| `integer` | `int` |
| `number` | `double` |
| `boolean` | `bool` |
| `["integer", "number"]` | `double` |
| `[T, "null"]` | `T` |
| `array` with `items` | `list(items)` |
| `array` with no `items` | `list(dyn)` |
| `object` with declared fields (including its `allOf` parts) | a record of those fields, with an extra-field type when `additionalProperties` explicitly allows extras |
| `object` with free keys and no declared fields | `map(string, T)` for an `additionalProperties` schema of type `T`, otherwise `map(string, dyn)` |
| `object` with no declared fields and `additionalProperties: false` | an empty record |
| `const`, `enum` | the type the values share |
| `oneOf` / `anyOf` whose branches agree | that type |
| `{}`, `true`, mixed types, an unresolved `$ref` | `dyn` |

**From a value** (`fromValue`), for workflow `params` (the defaults fix their types) and runner
config. A `bigint` is an `int` and a `number` is a `double`, as `evaluate` returns them; the CLI
reads YAML so that `3` is a `bigint` and `3.0` or `0.03` a `number`. So the type follows how the
value is written, as in CEL itself. A list's items are unified: records merge their fields, and
`int` widens to `double`. Mixed items, and an empty list's items, are `dyn`.

**Combining.** `intersect` keeps only the fields every shape has, with the types they agree on.
It is used when one expression runs against several objects, such as a gate whose stages run on
different runners. `unify` is its opposite.

**Fixed declarations** for what the factory computes itself, in `src/env.ts`:
`builtinVariables` (`change`, `risk`, `run`, a loop's progress, `event`, `approver`) and
`gateResultVariables` (what a gate kind's `pass_when` reads: `ci95` for
`builtin.bench_compare`; `verdict`, `confidence` and `findings` for `llm_judge`).

## Working with dynamic values

`work.params` in the v1beta1 WorkItem is a string-keyed map with dynamic values.
`toDeclaration` and `toVariables` report dynamic paths such as `work.params.*` in `open`.
Artifact schemas can declare free-form metadata or lists in the same way.

```ts
const checked = compile(
  "has(metadata.flags) && metadata.flags.enabled && items.exists(x, x.name == 'smoke')",
  { variables: { metadata: ["map", "dyn"], items: ["dyn"] } },
);
if (checked.ok) {
  evaluate(checked.program, {
    metadata: { flags: { enabled: true } },
    items: [{ name: "smoke" }],
  });
  // { ok: true, value: true }
}
```

The checker still rejects undeclared names, unknown fields on closed records, and operators
with incompatible static operands. Missing dynamic keys and lookups or overloads that depend
on the value can fail at evaluation. Use `has()` to test for a field before reading it.
A site's expected result type still applies. For example, a condition consisting of
`metadata.enabled` checks as `dyn` and evaluates successfully only if the value is a CEL
`bool`.

Dynamic bindings accept JSON nulls, booleans, strings, arrays and objects. At every nesting
level, a safe integral JavaScript number becomes a CEL `int` and other finite numbers
become `double`. JavaScript serializes `3.0` and `3` identically. Use a declared
`double` or an explicit CEL conversion such as `double(metadata.count)` when you need
double arithmetic. CEL allows mixed numeric comparisons, and arithmetic requires matching
numeric types such as `double(metadata.count) / 2.0`. `loop` is a reserved word, so read
a loop's progress through the stage id (`search.generation`).

## Rebuilding the reactor

Run `go/cel-wasm/build.sh` from the repository to regenerate the tracked asset. Go 1.24.1 was
used for the checked-in build. Include [licenses](licenses/) alongside a redistributed binary.
The [spike](../../spikes/cel/README.md) reproduces conformance and packaging measurements.
