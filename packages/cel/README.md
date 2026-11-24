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

For P0-11, the synchronous `checkExpression` function fits the `CelChecker.check` method.

```ts
import { checkExpression } from "@agentrail/cel";

const cel = { name: "cel-go Wasm", stub: false, check: checkExpression };
```

Run `go/cel-wasm/build.sh` from the repository to regenerate the tracked asset. Go 1.24.1 was
used for the checked-in build. Include [licenses](licenses/) alongside a redistributed binary.
The [spike](../../spikes/cel/README.md) reproduces conformance and packaging measurements.
