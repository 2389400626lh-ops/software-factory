# @agentrail/server

The coordinator's HTTP API v0 and the server behind `factory up` (P1-05). It implements [`packages/contracts/src/api.ts`](../contracts/src/api.ts) exactly, as a [Hono](https://hono.dev) fetch handler over an injected `ReadModelSource`. It holds no GitHub and no gate-engine code: verify mode (Wave 2) writes events to the store and injects the `rerun_gate` handler.

## Pieces

| File | What it does |
| --- | --- |
| `app.ts` | `createApp(options)`: every API v0 route, Host/Origin checks, security headers, static web app |
| `source.ts` | The `ReadModelSource` interface; `memorySource(events)` for tests and demo data |
| `core-source.ts` | `coreSource(store)`: a source over packages/core's event log in packages/store, plus `append(facts)` |
| `projection.ts` | Folds catalog `FactoryEvent`s into `RunSummary`, `EvidenceCard[]` and `InboxItem[]` |
| `sse.ts` | Server-sent events with resume, keepalives, backpressure and shutdown |
| `static.ts` | Serves a built web app directory with an SPA fallback |
| `serve.ts`, `serve-node.ts`, `serve-bun.ts` | The socket: `@hono/node-server` on Node, `Bun.serve` on Bun. The entry point picks one (ADR-0007) |
| `server.ts` | `startServer(options)`: app plus socket, with clean `close()` |
| `demo.ts` | `demoData(now, owner)`: five verify-only runs as catalog events, for `factory up --demo` |

```ts
import { coreSource, startServer } from "@agentrail/server";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";

const store = await openSqlite(".factory-local/factory.sqlite");
const source = await coreSource(store, { owner });
const server = await startServer({ serve: serveNode, source, version, me: owner, port: 0, webDir });
// ...
await server.close();
await source.close();
await store.close();
```

## `factory up`

`packages/cli/src/up.ts` starts this server over a SQLite event store and keeps it running until SIGINT or SIGTERM.

```sh
bun run web:build                                # once, so there is a web app to serve
bun packages/cli/src/bin.ts up --demo            # Bun; or: node packages/cli/src/bin.ts up --demo
# factory up: serving http://127.0.0.1:7347
```

- `--port <n>`: default **7347** on 127.0.0.1; `--port 0` picks a free one. A taken port exits 1 with a message that says so.
- `--state-dir <dir>`: default **`.factory-local/`** beside the nearest `.factory/` at or above the current directory (else in it). The store is `factory.sqlite` there. The directory is created `0700` with a `.gitignore` of `*`, so it is never committed. A second `factory up` on the same store exits 1 (SQLite holds an exclusive lock).
- `--web-dir <dir>`: default `apps/web/dist` of this checkout. Without a built web app it still starts, says how to build it, and serves the API.
- `--demo`: an **in-memory** store seeded with five verify-only runs (`demo.ts`); nothing touches the state directory. The in-progress run finishes over the next ~25 s, one event every 4 s, so live updates show over SSE.

The compiled binary (`bun run --cwd packages/cli build`) runs `up` as well; it finds no web app by default (its source path is virtual), so pass `--web-dir`.

## Routes

All under `/api/v0` (`API_ROUTES` in the contract). JSON bodies; errors are `{ ok: false, error }`.

| Route | Answer |
| --- | --- |
| `GET health` | `{ ok: true, version, mode: "local" }` |
| `GET me` | The local owner (`Principal`) |
| `GET runs` | `RunSummary[]`, newest first (by `createdAt`, then log order) |
| `GET runs/:id` | `{ run, evidence, events }`; 404 when unknown or not a run id |
| `GET inbox` | `InboxItem[]`: `blocked` runs and `inconclusive` gate results, oldest first |
| `GET events` | SSE: every event in log order |
| `GET runs/:id/events` | SSE: that run's events; 404 when unknown |
| `POST runs/:id/actions` | `{ kind: "rerun_gate", gate? }` → 202 `{ ok: true }`; 400 bad body, 404 unknown run, 413 over 16 KiB, 415 not JSON, 501 when no handler is injected (Wave 1) |

Unknown `/api/...` paths answer a JSON 404; a known path with the wrong method answers 405 with `Allow`. `GET runs`, `GET runs/:id` and `GET inbox` carry `x-factory-event-head`: the newest event id when the read began. Resuming a stream from it never skips an event, though it may replay one the body already reflects.

## Server-sent events

- `id:` is the event id (`<node>:<seq>`), `data:` the `FactoryEvent` JSON on one line. The stream starts with `retry: 2000` and sends `: keepalive` every 15 s.
- **No `Last-Event-ID`: the stream starts at the beginning of the log** (or of the run). With one, it starts strictly after that event. The header wins over a `lastEventId` query parameter, which exists because `EventSource` cannot set headers on its first connection.
- A malformed id is a 400; an id that is not in the log is a 410 (the client should reload its snapshot and reconnect without an id).
- Each stream is a cursor into the log. It reads a page after its cursor, sends it, and when caught up waits for the source's append notification. Events appended while a client is away or reconnecting are read from the log, so a resume has no gaps and no duplicates. A fast-check property test checks this with appends before, during and after each connection, for the whole log and per run.
- Backpressure: the body is a pull stream with a 64 KiB high-water mark, so the server reads more of the log only once the socket has taken what it had. A client whose queue stays full for 30 s is dropped (an error ends the response); it can resume. Memory per client is bounded by the high-water mark plus one page. Tests drive a raw TCP client that stops reading through both `node:http` and `Bun.serve`.
- `close()` ends every stream cleanly, then closes the socket.

## Security

- `startServer` binds `127.0.0.1` by default (`localhost` is the only alternative).
- Every request's `Host` must be exactly `127.0.0.1:<port>` or `localhost:<port>`; anything else is a 403 (DNS rebinding).
- Every request other than GET, HEAD and OPTIONS must carry `Origin` equal to `http://<its Host>`; a missing or different Origin is a 403 (CSRF). There are no CORS headers.
- Every response carries `Content-Security-Policy` (`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy` and `Cross-Origin-Resource-Policy: same-origin`, and a `Permissions-Policy`. API responses are `Cache-Control: no-store`. Styles need `'unsafe-inline'` because the UI components render React 19 `<style>` elements; scripts never do.

## Static web app

With `webDir` set (a directory holding `index.html`, such as `apps/web/dist`): files get their content type and `content-length`; Vite's hashed `assets/name-<hash>.ext` get `Cache-Control: public, max-age=31536000, immutable`, everything else `no-cache`. A path whose last segment has no extension (a client route such as `/runs/r_1`) falls back to `index.html`; a missing file with an extension is a plain-text 404. The path is decoded once and anything with `..`, `.`, a backslash or NUL is refused, so nothing outside the directory is served. Without a web app, non-API paths answer a 404 page that says to run `bun run web:build`.

## Read models: what core has and what is derived here

packages/core today has the durable log (gapless per-node ids, HLCs, receipts) and a generic per-stream projection mechanism, but **no catalog projections**: nothing in core builds `RunSummary`, `EvidenceCard` or `InboxItem`. `coreSource` therefore pages through the log in append order (`historyPage`) and folds each catalog event with `projection.ts`, in memory, rebuilt at open. Events that are not catalog events (the engine's own `effect.*` bookkeeping) are skipped. Writes go through `engine.handle` with a pass-through domain whose commands each carry one catalog fact, validated against `events.schema.json`, with the command key as the idempotency key. Another in-process writer on the same store (the Wave 2 run machine) is picked up by `sync()` or `pollMs`.

How the fold derives each read model, and its gaps:

- **RunSummary**: from `run.created` (+ the `work_item.created` it names), `run.status_changed` (status, reason, detail, waiting, blocked, completedAt), `run.risk_classified`, `stage.*` (the rail, in order first seen, since the workflow definition is not in the log), `stage.completed` usage (cost, active time), `artifact.recorded` and the gate events. `gates` counts the current artifact's latest results; `advisory` counts advisory and shadow gates that did not pass.
- **EvidenceCard**: one per artifact hash, newest first. Rows come from `gate.pass_started` (pending) and `gate.result_recorded`, then `gate.waived` and `gate.inconclusive_resolved`. `history` summarizes earlier versions. `evidenceHash` is the SHA-256 of the card's canonical rows (there is no evidence bundle yet). `claims`, `files` and `diffStat` stay empty: no catalog event carries them.
- **InboxItem**: v0 only: `blocked` for a blocked run, `inconclusive` for each non-shadow inconclusive result on the current artifact. The owner is the run's `waiting.owner`, else the local owner.
- `gate.pass_started` lists gate names only, so a pending row's `kind` and `enforcement` are guesses (`command`, `hard_mandatory`) until its result arrives. A skipped stage's `kind` is `agent` unless an earlier `stage.started` named it.

## Tests

```sh
bun run test packages/server packages/cli/test/up.test.ts   # Vitest on Node
bun test packages/server packages/cli/test/up.test.ts       # Bun
```

Route-by-route contract tests type bodies against `api.ts`; every demo event and every read model the demo produces validates against the v1beta1 schemas.
