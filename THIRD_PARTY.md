# Third-party code

Code copied or adapted from other projects. Each entry pins the exact commit we copied from. We never track upstream `main`.

| What | Source | Commit | License | Where it lives here |
| ---- | ------ | ------ | ------- | ------------------- |
| affectUI free items (37 components) | https://www.affectui.com/r/{name}.json | hashes in `apps/web/affectui.lock.json` | MIT | `apps/web/src/components/ui/` |
| affectUI Pro items (40 components) | https://www.affectui.com/r/{name}.json (paid, needs a seat) | hashes in `apps/web/affectui.lock.json` | [affectUI Pro license](https://www.affectui.com/license): allowed inside this product with the notice at the top of each file; never published on its own, as a package, or in a UI kit or component library | `apps/web/src/components/ui/` |
| Go 1.24.1 | https://github.com/golang/go | `339c903a75c3fe936fb4ed6c355d15e6081d6af3` | BSD-3-Clause, IANA zone data public domain | Runtime, standard library and zone data linked into `packages/cel/src/cel.wasm.gz`. Notices in `packages/cel/licenses/`. |
| cel-go v0.32.0 | https://github.com/cel-expr/cel-go | `f2039bc647bca407d882d90436fc8b91bab1ae62` | Apache-2.0 | Parser, checker and evaluator linked into `packages/cel/src/cel.wasm.gz`. License in `packages/cel/licenses/`. |
| CEL spec Go bindings v0.25.1 | https://github.com/cel-expr/cel-spec | `7f3c4c513b42d471d0be9439bf5bde38f45f8404` | Apache-2.0 | Protobuf bindings linked into `packages/cel/src/cel.wasm.gz`. License in `packages/cel/licenses/`. The spike downloads the v0.26.0 suite at `21ec6f4e52e8d694687ff9ed7408d3eccbb955d7` through its Go module. |
| ANTLR Go v4.13.1 | https://github.com/antlr4-go/antlr | `4d7e18847d8881a176db3d7cca909e3f3942a05f` | BSD-3-Clause | Parser runtime linked into `packages/cel/src/cel.wasm.gz`. License in `packages/cel/licenses/`. |
| Go YAML v3.0.4 | https://github.com/yaml/go-yaml | `c3552c15f996075a7634df5159d9161c67bf3d76` | MIT and Apache-2.0 | Dependency of cel-go linked into `packages/cel/src/cel.wasm.gz`. Notices in `packages/cel/licenses/`. |
| Go experimental packages | https://go.googlesource.com/exp | `9b4947da3948bdd8d6ae728bc4ba72b93f61e841` | BSD-3-Clause | Dependency of ANTLR linked into `packages/cel/src/cel.wasm.gz`. Notices in `packages/cel/licenses/`. |
| Google Go API and RPC types | https://github.com/googleapis/go-genproto | `f6391c0de4c7faa7ff952a3e47cf1dd2cdb18aaf` | Apache-2.0 | Protobuf bindings linked into `packages/cel/src/cel.wasm.gz`. License in `packages/cel/licenses/`. |
| Protobuf for Go v1.36.10 | https://go.googlesource.com/protobuf | `f9fa50e26c0ffec610c509850484a5fdecdb26ec` | BSD-3-Clause | Protobuf runtime linked into `packages/cel/src/cel.wasm.gz`. Notices in `packages/cel/licenses/`. |
| Headscale example config (adapted: values trimmed and changed for a local spike) | https://github.com/juanfont/headscale/blob/v0.29.7/config-example.yaml | `c9cf210b8bc84d13177e18b91f555788a44b47b6` (v0.29.7) | BSD-3-Clause, © 2020 Juan Font | `spikes/net/headscale/config.yaml` |
| tsnet test harness: in-process `testcontrol` + DERP setup (about 15 lines, adapted from `startControl`) | https://github.com/tailscale/tailscale/blob/v1.104.7/tsnet/tsnet_test.go | `cbc74fe48ef1b1649f69a4d9a602319427e25102` (v1.104.7) | BSD-3-Clause, © 2020 Tailscale Inc & contributors | `go/factory-net/internal/node/node_integration_test.go` |
