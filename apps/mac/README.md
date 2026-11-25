# apps/mac: the Mac app (prototype, Milestone 1c)

A native macOS shell around the same web UI (`apps/web`), built on [Electrobun](https://electrobun.dev) 2.0.7: a Bun main process and the system WKWebView. Why Electrobun and not Electron or Swift is in [ADR-0010](../../docs/decisions/0010-mac-app.md).

What it does:

- **Runs `factory up` itself** on a free 127.0.0.1 port and supervises it. It restarts the engine with backoff if it exits (on the same port), stops it on quit, and keeps its log in `~/Library/Logs/Agentrail Factory/factory-up.log` ("Show engine log" in the menu opens it in Console).
- **One window** on the web UI that engine serves. Closing it keeps the app in the menu bar; "Open Factory" brings it back.
- **A menu-bar icon with the "Needs you" count** (`◆ 3`): the inbox items that are yours, from `GET /api/v0/inbox`, re-read on every event of the `GET /api/v0/events` stream. The menu lists them; picking one opens its run.
- **A notification when a new item needs you.** Clicking it opens that run in the window. Several new items at once give one summary notification, which opens the inbox.
- **Deep links:** `agentrail://runs/<run id>` (optionally `?tab=gates` and the other run tabs) and `agentrail://inbox`. A dev build uses `agentrail-dev://`.
- **Demo mode:** sample data with no GitHub (`factory up --demo`, in memory). Turn it on with `bun run --cwd apps/mac dev -- --demo` (which sets `AGENTRAIL_DEMO=1`), or with "Use demo data" in the menu (saved in `settings.json`, so an installed app keeps it). Electrobun's launcher doesn't pass command-line arguments to the app, so `open … --args --demo` does nothing. Demo data adds no inbox items while it plays, so in demo mode the app posts one notification at start; "Send a test notification" in the menu posts another.

## Run it

```sh
bun install                              # at the repo root
source ~/.nvm/nvm.sh && nvm use          # Node 24, for the web build
bun run --cwd apps/mac dev -- --demo     # dev build: the checkout's engine and apps/web/dist
bun run --cwd apps/mac dev               # the same, with a real store in Application Support
bun run --cwd apps/mac build             # app bundle + DMG (ad-hoc signed)
```

- **`dev`** builds a dev copy (`shell/build/dev-macos-arm64/Agentrail Factory-dev.app`, bundle id `co.agentrail.factory.dev`) and starts it. It runs `packages/cli/src/bin.ts up` from this checkout with the app's own Bun, and builds `apps/web/dist` first if it's missing. Console output goes to the terminal.
- **`build`** builds the web app and the compiled engine (`packages/cli/dist/factory`), copies both into the bundle, runs `electrobun build --env=stable`, then signs the finished app ad hoc. Output:
  - `apps/mac/build/Agentrail Factory.app` (≈180 MB) and `apps/mac/build/Agentrail Factory.dmg` (≈62 MB);
  - Electrobun's own self-extracting wrapper and its DMG in `shell/build/` and `shell/artifacts/`.
- **Install the build** by dragging the app into `~/Applications` or `/Applications`. macOS routes `agentrail://` links, and allows notifications, only for an app installed there; it ignores an app under a temporary or hidden folder (this checkout lives under `~/.t3/…`). Then:

  ```sh
  echo '{"demo":true}' > ~/Library/Application\ Support/co.agentrail.factory/settings.json  # or the menu
  open ~/Applications/"Agentrail Factory.app"
  open "agentrail://runs/r_demo921?tab=gates"
  ```

  The first notification asks for permission. If it never asks, look in System Settings → Notifications.
- **Real data:** without demo mode the engine keeps its store in `~/Library/Application Support/co.agentrail.factory/state/` (a dev build: `co.agentrail.factory.dev`).
- **What the app shows** is also written to `~/Library/Application Support/co.agentrail.factory/status.json`: the engine state and URL, the menu-bar title, the items, the last notification and the last page opened. Use it for scripts and support.

The first `dev` or `build` downloads Electrobun's toolchain (Hutch 0.30.0, Bun 1.4.4, the Electrobun 2.0.7 core; ≈120 MB) from Electrobun's GitHub Releases into `apps/mac/.hutch-home/`, checking each SHA-256. Set `HUTCH_HOME` to share one copy between checkouts. Nothing is installed outside the repo, and `electrobun init` (which would install Hutch globally) is never run.

## Layout

```
src/            runtime-neutral logic, tested under Vitest (Node) and bun test
  supervisor.ts   runs and restarts `factory up`; parses its "serving" line
  inbox.ts        the "Needs you" count and new items: GET inbox + the event stream
  sse.ts          an incremental server-sent events parser
  deep-link.ts    agentrail:// links → web app paths
  present.ts      menu-bar title, menu lines, notification text
  log-file.ts     the engine log (capped, one rotation)
test/           tests for the above; inbox.test.ts runs against packages/server in-process
shell/          the Electrobun project (not in the root typecheck; it needs the Hutch devkit)
  electrobun.config.ts, hutch.config.ts   pinned versions, bundle id, URL scheme, files to bundle
  src/bun/index.ts                        the main process: window, menu bar, notifications, links
  src/bun/notification-click.ts           a UNUserNotificationCenter delegate through bun:ffi
scripts/        dev.ts, build.ts, hutch.ts (runs the Electrobun CLI), sign-adhoc.ts
spike/          ADR-0010's spike: the same minimal shell on Electron and Electrobun, and the measurements
```

Typecheck the shell (after a `dev` or `build`, which creates `shell/.hutch/devkit`):

```sh
bunx tsc -p apps/mac/shell/tsconfig.json
```

## The spike

```sh
bun run --cwd apps/mac spike:build      # Electron 45.4.1 and Electrobun 2.0.7, into $SPIKE_DIR
bun run --cwd apps/mac spike:measure    # bundle size, cold/warm start, idle memory
```

`SPIKE_DIR` defaults to `$TMPDIR/sf-p1-16-mac-spike`, outside the repo; caches live there too. `SPIKE_RUNS` (7) and `SPIKE_MEMORY_RUNS` (5) set the sample counts. Results go to `$SPIKE_DIR/out/results.json`. The spike apps open windows and post notifications while they run.

## Known limits (see ADR-0010)

- Signing is ad hoc. Notarization, Gatekeeper and auto-update need the owner's Apple Developer ID; the updater is off (`updateAuthority: "none"`).
- Electrobun has no notification-click event. The FFI delegate can tell *that* a notification was clicked but not *which*, so the app keeps one notification at a time.
- No launch at login and no Keychain yet (Milestone 1c).
- No screenshots in `docs/`: screen capture wasn't permitted where this was built.
