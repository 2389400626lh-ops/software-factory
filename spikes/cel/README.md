# P0-10 CEL conformance and packaging spike

Run from the repository root with Go 1.24+, Bun and Node 24.

```sh
source ~/.nvm/nvm.sh && nvm use
spikes/cel/run.sh
```

The optional first argument selects an output directory. The default is `spikes/cel/dist/`.
The script installs locked npm candidates into a temporary directory with lifecycle scripts
disabled, reads the official CEL corpus, builds a conformance-only cel-go WASI reactor, and runs
the corpus and three representative policies. It writes `sections.tsv`, `metrics.json` and a
per-case JSON Lines file in `cases/` for each engine. It reports any candidate timeout as
aborted and exits unsuccessfully if the chosen engine fails either runtime smoke. To regenerate
the shipped factory reactor before measuring, run `go/cel-wasm/build.sh`.

## Method

- Official [cel-spec simple/textproto v0.26.0](https://github.com/cel-expr/cel-spec/tree/21ec6f4e52e8d694687ff9ed7408d3eccbb955d7/tests/simple/testdata),
  2,771 cases in 208 populated sections. The `unknowns` input file contains no cases at this pin.
  Go decodes the original textproto with the official descriptors. Both runners consume the
  same test cases. [Section results](sections.tsv) list passes and percentages for all cases.
- Each candidate adapter evaluates the input and compares the value with the corpus
  expectation. Typed assertions check the inferred result where the API supplies one.
  Error assertions require an evaluation error and are compared by outcome across engines
  without cross-engine message matching. Parse, check, and planning failures count as
  failures. The adapters honor `disable_check` where the public API allows. Unsupported
  bindings, types or flags and aborted cases stay in the denominator.
- The baseline uses the same cel-go release and WASI host as the wrapper with a separate
  conformance configuration for test declarations, proto fixtures, namespace and extensions.
  The baseline omits the suite's private `cel.block` test macros. The JS adapters use their
  native value types where available. Number-only adapters require exact safe integers.
  Several adapters lack protobuf binding support or extension wiring. Interpret the totals as
  measured interoperability through these APIs and adapters.
- Type probes check a declared `int` and its inferred type, misuse of a string method on that
  integer, an unknown record field, and the inferred string type of an approval selector.
- Performance uses the risk path classifier, decimal confidence gate and approval selector.
  Cold time measures module or reactor initialization plus preparation and the first successful
  evaluation. Warm time is arithmetic mean wall-clock microseconds per evaluation from 2,000
  calls after 100 warmups, with prepared programs reused where the API supports them.
  Timings include the adapter and result conversion. The Hey Jordan Parker public evaluator
  reparses on each call. Builds use the minified Bun JS bundle size including the harness,
  with Wasm size reported separately. Standalone smokes run `bun build --compile` binaries and
  hide the source Wasm asset. The script signs local macOS binaries with `codesign --sign -`.

## Measured results

Apple M4 Pro, macOS arm64, Node v24.22.3, Bun v1.2.15 and Go v1.24.1.
Maintenance signals are npm registry update dates for npm packages.
Type probes appear in order as declared integer / wrong type / unknown field /
inferred approval result. Runtime smoke means all three policies returned the expected result.

| Candidate | License | Maintenance signal | Corpus pass | Type probes | Node 24 smoke | Bun binary smoke |
| --- | --- | --- | ---: | --- | --- | --- |
| [@bufbuild/cel](https://github.com/bufbuild/cel-es) 0.6.2 | Apache-2.0 | 2026-11-04 | 1,855/2,771 (66.9%) | —/—/—/— | Pass | Pass |
| [cel-js](https://github.com/ChromeGG/cel-js) 0.8.2 | MIT | 2025-07-11 | 439/2,771 (15.8%) | —/—/—/— | Fail | Fail |
| [@heyjordanparker/cel-js](https://github.com/heyJordanParker/cel-js) 0.14.0 | MIT | 2026-11-20 | 1,365/2,771 (49.3%) | ✓/—/✓/— | Pass | Pass |
| [@marcbachmann/cel-js](https://github.com/marcbachmann/cel-js) 8.0.0 | MIT | 2026-07-07 | 1,172/2,771 (42.3%) | ✓/✓/✓/✓ | Pass | Pass |
| [@libdbm/libcel-ts](https://github.com/libdbm/libcel-ts) 2.0.0 | BSD-3-Clause | 2026-09-07 | 1,614/2,771 (58.2%) | —/—/—/— | Pass | Pass |
| [@telorun/cel](https://github.com/telorun/telo) 0.139.2 | MIT | 2026-11-23 | 1,289/2,771 (46.5%) | ✓/✓/✓/✓ | Pass | Pass |
| [@sourceregistry/cel-lite](https://github.com/SourceRegistry/cel-lite) 1.2.0 | Apache-2.0 | 2026-07-22 | 331/2,771 (11.9%) | —/—/—/— | Fail | Fail |
| [@marvec/cel-vm](https://github.com/marvec/cel-vm) 1.0.6 | MIT | 2026-04-21 | 1,396/2,771 (50.4%) | —/—/—/— | Pass | Pass |
| [wasm-cel](https://github.com/invakid404/wasm-cel) 0.5.2 | MIT | 2026-03-12 | 1,234/2,771 (44.5%) | ✓/✓/—/✓ | Pass | Fail |
| [cel-go WASI](https://github.com/cel-expr/cel-go/tree/f2039bc647bca407d882d90436fc8b91bab1ae62) v0.32.0 | Apache-2.0 | Active reference implementation | 2,677/2,771 (96.6%) | ✓/✓/✓/✓ | Pass | Pass |

| Candidate | Minified JS (KiB) | Raw Wasm (MiB) | Cold load Node / Bun (ms) | Warm Node risk / gate / approval (µs) | Warm Bun risk / gate / approval (µs) |
| --- | ---: | ---: | ---: | ---: | ---: |
| `@bufbuild/cel` | 300.0 | — | 19.5 / 8.4 | 3.11 / 1.73 / 0.90 | 3.05 / 1.71 / 0.93 |
| `cel-js` | 175.1 | — | 132.4 / 19.0 | — / 1.80 / 1.59 | — / 1.58 / 1.38 |
| `@heyjordanparker/cel-js` | 110.7 | — | 32.1 / 6.4 | 97.10 / 86.19 / 83.84 | 80.72 / 74.41 / 70.28 |
| `@marcbachmann/cel-js` | 96.8 | — | 10.1 / 6.9 | 1.04 / 0.62 / 2.22 | 1.11 / 0.70 / 0.44 |
| `@libdbm/libcel-ts` | 74.6 | — | 2.8 / 2.7 | 1.81 / 0.91 / 0.54 | 1.89 / 1.57 / 0.77 |
| `@telorun/cel` | 362.7 | — | 25.1 / 8.6 | 0.85 / 0.55 / 0.31 | 0.99 / 0.69 / 0.66 |
| `@sourceregistry/cel-lite` | 24.2 | — | 1.5 / 1.3 | — / 0.55 / 0.29 | — / 0.59 / 0.39 |
| `@marvec/cel-vm` | 84.3 | — | 6.6 / 4.6 | 1.32 / 0.79 / 0.68 | 2.24 / 0.62 / 0.58 |
| `wasm-cel` | 21.3 | 18.26 | 89.0 / — | 33.40 / 24.53 / 20.52 | — |
| `cel-go WASI` | 6.3 | 15.22 | 105.3 / 89.4 | 41.59 / 23.91 / 18.78 | 56.20 / 28.15 / 17.15 |

The factory embeds the cel-go reactor as a 3.04 MiB gzip asset. The conformance reactor is
separate and enables additional libraries. The published `wasm-cel` loader failed when the
compiled binary tried to resolve its external Go runtime. The two other smoke failures are
the risk classifier, where `cel-js` rejected `startsWith` and CEL Lite returned a different
answer.

`npm view cel-ts` returned 404. Registry discovery surfaced the maintained scoped
`@libdbm/libcel-ts`, which the spike includes. The JS list covers the published full engines
with recent release activity found in registry search, the originally named `cel-js`, and
CEL Lite as a reduced-scope comparison. Parser-only packages and native bindings do not
provide an independent JavaScript evaluation baseline.

See [ADR-0008](../../docs/decisions/0008-cel.md) for the selection and remaining gaps.
