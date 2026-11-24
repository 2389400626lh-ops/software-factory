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
  Declarations use CEL scalar names, a single-element tuple for a list, and a field map for
  a record. Integer and double declarations are distinct. CEL requires `1.0` and `2.0` for
  arithmetic with doubles.
- Compile failures include all available parser or checker diagnostics. Lines and Unicode
  code-point columns are one-based. Offsets are zero-based UTF-16 indices into the expression.
- `evaluate` takes JSON bindings. Declared integers must be safe JavaScript integers.
  Absent fields are observable with `has()` and produce an error when read directly. Errors
  return `ok: false` so mandatory-gate callers can fail closed.
- CEL integer results are `bigint`. Lists and maps become arrays and read-only maps.
  Protobuf-valued results carry a type tag and JSON value. Map results have a stable iteration
  order. Comprehensions are restricted to statically typed lists. Engine time and randomness
  are unavailable to expressions. Pass an explicit time binding when a policy needs one.
- Source is bounded to 4,096 code points with AST limits, each JSON request and encoded result
  to 256 KiB, and evaluation to 10,000 cel-go cost units. The cost units measure CEL operations.
  They are distinct from elapsed time.

The synchronous `checkExpression` function is the CLI's `CelChecker.check`. `factory validate`
passes it the exact `variables` in scope at each expression (see packages/cli's README,
"CEL scopes"). Without them it falls back to a fixed table per site.

## Where declarations come from

`src/declare.ts` builds declarations from what a factory definition already says about its
data. It produces a `CelShape`, which can say `dyn` where the source leaves a type open, and
`toDeclaration` / `toVariables` turn shapes into engine declarations.

**From a JSON Schema** (`fromJsonSchema`), for artifacts (their `schema`) and the work item
(`work-item.schema.json`). `$ref`s resolve across the schema files passed in.

| JSON Schema | CEL |
| --- | --- |
| `string`, with any `pattern`, `format` or `enum` | `string` |
| `integer` | `int` |
| `number` | `double` |
| `boolean` | `bool` |
| `["integer", "number"]` | `double` |
| `[T, "null"]` | `T` |
| `array` with `items` | `list(items)` |
| `object` with `properties` (and its `allOf` parts) | a record of those properties |
| `const`, `enum` | the type the values share |
| `oneOf` / `anyOf` whose branches agree | that type |
| `{}`, `true`, `object` with no `properties` (including a map with `additionalProperties`), `array` with no `items`, mixed types, an unresolved `$ref` | `dyn` |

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

**`dyn`.** The Wasm engine accepts only `bool`, `string`, `int`, `double`, lists and records. It
has no `dyn` and no map declaration, so `toDeclaration` leaves an open field out and lists its
path in `open`. An expression that reads one fails with "undefined field", and the CLI adds a
note naming the open path. In the examples nothing CEL reads is open: every artifact that an
expression reads declares a closed schema. Adding `"dyn": cel.DynType` (and a pass-through
`bind`) to `go/cel-wasm/schema.go` would let `toDeclaration` keep those fields.

Two CEL rules the examples ran into: `int` and `double` don't mix in arithmetic (`x / 2.0`,
`1.0 + x`), though they may be compared; and `loop` is a reserved word, so a loop's progress is
read through the loop stage's id (`search.generation`).

Run `go/cel-wasm/build.sh` from the repository to regenerate the tracked asset. Go 1.24.1 was
used for the checked-in build. Include [licenses](licenses/) alongside a redistributed binary.
The [spike](../../spikes/cel/README.md) reproduces conformance and packaging measurements.
