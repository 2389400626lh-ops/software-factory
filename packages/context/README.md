# @agentrail/context

The team context service, v1 (architecture plan §5.8): what the team has decided and learned, kept as events on the coordinator, and handed to agents in a pack that fits their prompt.

It has two halves:

- **A domain** for the core engine (`contextDomain()`): the commands, the rules for what may be written, and the events. It is deterministic and replays from its events.
- **A read model** (`contextModel()`), folded from the log: records and reservations as of any position, search, and the pack assembler.

`contextService()` puts both behind one object.

## Records

A record is a Decision, Spec, Convention, Runbook, Note or RunSummary (`decision`, `spec`, `convention`, `runbook`, `note`, `run_summary`). Its content is a title, a Markdown body, tags, a scope, relations to other records, and the run it came from.

- **Scope:** the whole team, one repository (`owner/name`), or path globs of one repository.
- **Relations:** `supersedes`, `depends_on`, `blocks`, `derived_from`, from this record to another by id. A relation may name a record that doesn't exist yet; readers say when a target is missing.
- **Revisions:** a revision replaces the whole content. Its digest is the SHA-256 of the canonical JSON of `{ recordId, kind, content }`, with tags, paths and relations sorted, so two writes that mean the same thing have one digest.
- **The guard:** `revise` and `retire` name the digest the writer read (`expect`). A writer who read an older revision is refused with `stale_revision` and the current digest, so nobody overwrites a revision they never saw.
- **Retiring:** a retired record stays readable. Search and packs leave it out, as they leave out a record that an active record supersedes. Retiring the replacement restores what it replaced.
- **Who may replace what:** a supersession displaces its target from searches and packs, so it takes the authority to write the target. A `supersedes` relation counts only when the replacing record's kind takes at least the access the target's kind takes (`maySupersede`, ranked `work_items.create` < `runs.act_any` < `workflows.propose`): a note can replace a note, never a convention, decision, spec, runbook or run summary. The read model applies this to every revision, created or revised, because the decider sees only the record it writes and can't read the target. An agent names no record it replaces at all.

## Events and streams

Seven event types, in `schemas/v1beta1/events.schema.json`, with an example history in `examples/events/context.yaml`:

| Stream | Events |
| --- | --- |
| `context:record:<recordId>` | `context.record_created`, `context.record_revised`, `context.record_retired` |
| `context:paths:<repository>` | `context.paths_reserved`, `context.reservation_renewed`, `context.reservation_released`, `context.reservation_expired` |

The engine keeps one small row per stream: a record's kind, revision and digest, and a repository's live reservations. Record bodies are never copied into a projection row.

## Reading as of a position

The model counts the context events it has folded. That count is a **position**, and it is the same on the coordinator and on every replica, because they hold the same log. `model.at(asOf)` takes a position or the id of any event of the log (the API's `x-factory-event-head`), and returns a view: `get`, `revision`, `history`, `records`, `outgoing`, `incoming`, `reservations`, `conflicts`.

Nothing folded is changed afterwards, so a view of the past costs what a view of the head costs and never goes stale. A view as of a position holds exactly what folding the log up to that position gives.

What a read returns is deep-frozen: a record's content (scope, tags, relations), its `supersededBy`, who wrote it, and a reservation's paths and holder. A reader that holds a result can't change what a later read, search or pack sees under the same position and digest.

## Search

`searchContext(view, query)` filters by kind, by what applies to a repository and paths, by scope level, tags, run and text. It is always bounded:

- at most 100 hits a page (20 by default), whatever limit is asked for;
- a hit carries a one-line snippet, never the body;
- the text is at most 256 characters, and its first 8 distinct words are searched for.

Text matches when every word is found in the title, the tags or the body. Results come best match first, then most recently written, then by id. A cursor names the position its first page was read at, and `service.search` reads the following pages there, so pages don't shuffle while records are written.

The search scans the view's records. A full-text index can go behind the same function later.

## The context pack

`assemblePack(view, request)` builds what a stage's agent reads, within a token budget. The same view and request always give the same pack, with the same digest, and the pack names the position it was read at.

It packs, in this order: the caller's pinned texts (the work item, AGENTS.md's table of contents); the seed records the work links to; what the seeds depend on, were derived from, or are blocked by; then the conventions, decisions and specs, and runbooks whose scope applies; then the few run summaries and notes that are related to the request's text or paths. Inside a group, the narrower scope comes first.

Every item says why it is there (`why`), and everything left out is listed with the reason: `over_budget` (with what it would have cost), `over_limit`, `retired`, `superseded` (with what replaced it) or `missing`. A record the work links to is cut to fit when it doesn't fit whole.

Tokens are counted by `estimateTokens` (a third of the UTF-8 bytes, which runs high) unless the request brings a counter. The pack's whole text is checked against the budget with whichever counter is used.

## Path reservations

A reservation is a lease on path globs of one repository, held by a run, one fanout branch of a run, or a person.

- `reserve` is refused with `conflict`, and the reservations in the way, when another holder's live reservation overlaps the paths.
- `heartbeat` moves the deadline to one lease length from now. A deadline never moves earlier.
- `release` frees the paths at once.
- **A lease ends at its deadline by itself.** Every decision and every read compares the deadline with the clock, so paths are free the moment it passes. A timer then writes `context.reservation_expired` as the record of it; nothing waits for that timer.

`intentBriefing(view, { repository, paths, now })` lists who else holds overlapping paths, for a run's prompt. It takes no reservation.

Reservations are advisory: they don't stop a file being written. The run domain decides what a conflict means for a run.

Path globs take literal characters, `?`, `*` and a whole-segment `**`, so an overlap can be decided exactly. A glob that names a directory covers everything in it. Character classes, `{a,b}` and NUL are refused; list two globs. Two globs overlap only where a path a repository can hold matches both, every segment a name other than empty, `.` and `..`: `src/.?` and `src/?.` meet only on `src/..`, so they don't overlap.

## Who may write

`contextDomain({ mayWrite })` asks the policy it is given. Without one (solo mode):

- a person or the system may write anything, except a reservation held in another person's name;
- an agent may write notes and run summaries that name its own run, with no `supersedes` relation, and hold reservations for its own run;
- an effector may write nothing.

For team mode, `accessFor(command, head)` names the `AccessAction` (ADR-0015) a person needs: `work_items.create` for a note or a reservation, `runs.act_any` for a run summary, and `workflows.propose` for a convention, decision, spec or runbook, because those go into every agent's prompt. Reading is `read`. A command carries `authenticatedBy` for the policy to check with the directory's `canActAs`.

## Using it

```ts
const core = engine(store, node, contextDomain(), clock);
const service = contextService({ handle: core.handle, reader: contextReader(store), clock });

const { recordId } = await service.create(
  { key: "idempotency-key", actor },
  { kind: "decision", content: { scope: { level: "team" }, title: "…", body: "…" } },
);
const record = await service.get(recordId);
await service.revise({ key, actor }, recordId, record.digest, { ...record.content, body: "…" });

const page = await service.search({ repository: "acme/web", text: "ledger" });
const pack = await service.pack({ budget: { tokens: 4000 }, repository: "acme/web", seeds: [recordId] });
const past = await service.at(pack.pack.asOf.position); // the view that pack was built from
```

Composed with other domains, give it the stream prefix `CONTEXT_PREFIX` (`context:`).

## What v1 leaves out

- It is not yet composed into `factory up`'s engine, and nothing serves it over the API or the factory MCP.
- No review step for an agent's records ("reviewed if policy requires", §5.8).
- No embeddings, and no full-text index.
- No restricted records: every record is readable by whoever may `read`.
- No documents edited together (CRDTs).
