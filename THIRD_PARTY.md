# Third-party code

Code copied or adapted from other projects. Each entry pins the exact commit we copied from. We never track upstream `main`.

| What | Source | Commit | License | Where it lives here |
| ---- | ------ | ------ | ------- | ------------------- |
| —    | —      | —      | —       | —                   |
| affectUI free items (37 components) | https://www.affectui.com/r/{name}.json | hashes in `apps/web/affectui.lock.json` | MIT | `apps/web/src/components/ui/` |
| affectUI Pro items (40 components) | https://www.affectui.com/r/{name}.json (paid, needs a seat) | hashes in `apps/web/affectui.lock.json` | [affectUI Pro license](https://www.affectui.com/license): allowed inside this product with the notice at the top of each file; never published on its own, as a package, or in a UI kit or component library | `apps/web/src/components/ui/` |
| Headscale example config (adapted: values trimmed and changed for a local spike) | https://github.com/juanfont/headscale/blob/v0.29.7/config-example.yaml | `c9cf210b8bc84d13177e18b91f555788a44b47b6` (v0.29.7) | BSD-3-Clause, © 2020 Juan Font | `spikes/net/headscale/config.yaml` |
| tsnet test harness: in-process `testcontrol` + DERP setup (about 15 lines, adapted from `startControl`) | https://github.com/tailscale/tailscale/blob/v1.104.7/tsnet/tsnet_test.go | `cbc74fe48ef1b1649f69a4d9a602319427e25102` (v1.104.7) | BSD-3-Clause, © 2020 Tailscale Inc & contributors | `go/factory-net/internal/node/node_integration_test.go` |
