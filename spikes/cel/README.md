# CEL selection: preliminary research

This is an incomplete spike, not a conformance report. No candidate has been
selected. In particular, no pass rates, benchmark numbers, or binary support
have been measured.

Registry metadata observed 2026-11-24:

| Candidate | Version | License | Registry modified | Initial observation |
| --- | --- | --- | --- | --- |
| [@bufbuild/cel](https://github.com/bufbuild/cel-es) | 0.6.2 | Apache-2.0 | 2026-11-04 | Upstream [type checking issue](https://github.com/bufbuild/cel-es/issues/129); verify released behavior. |
| [cel-js](https://github.com/ChromeGG/cel-js) | 0.8.2 | MIT | 2025-07-11 | Parser/evaluator; checker and conformance unverified. |
| [wasm-cel](https://github.com/invakid404/wasm-cel) | 0.5.2 | MIT | 2026-03-12 | Go/Wasm package documents variable declarations and output type checking. Test typed object fields, limits, and binary packaging. |
| cel-ts | unavailable | unknown | unknown | `npm view cel-ts` returned 404; determine whether the plan refers to another package or repository. |

Reproduce registry metadata with Node 24 and `npm view <package> version license time.modified repository.url`.

The necessary next step is to pin candidates and the official cel-spec test data,
run section-by-section conformance against each and a cel-go Wasm baseline, and
measure type checking, costs, speed, size, Bun compiled binary and Node 24. Do
not infer any of these results from the table above. Investigate other maintained
implementations as well. The wrapper must reject unknown fields, not merely
provide map types whose keys are unchecked, and must enforce a real evaluation
budget; a Promise timeout cannot interrupt synchronous evaluation.
