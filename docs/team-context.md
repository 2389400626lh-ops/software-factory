# Team Context: Versioned Decisions, Conventions and Runbooks for Agent Prompts

Team context is what a team has decided and learned, stored as versioned records in the factory's event log and handed to each agent attempt as a bounded, deterministic **context pack** in its prompt. It replaces ad-hoc repository notes and tribal knowledge with records that have a kind, a scope, relations, and a revision history.

The service is [`packages/context`](../packages/context/README.md). `factory up` wires it in [`packages/cli/src/up-context.ts`](../packages/cli/src/up-context.ts) (storage and permissions) and [`packages/cli/src/up-context-prompt.ts`](../packages/cli/src/up-context-prompt.ts) (prompt packing).

## Records

| Kind | Value | Typical use |
| --- | --- | --- |
| Decision | `decision` | "We use Postgres row-level security for tenant isolation" |
| Spec | `spec` | The agreed design of a feature |
| Convention | `convention` | Naming, testing, or error-handling rules |
| Runbook | `runbook` | How to roll back a deploy |
| Note | `note` | Something learned during a run |
| Run summary | `run_summary` | What a finished run did and why |

A record's content is a title, a Markdown body, tags, a scope, relations to other records, and the run it came from.

**Scope** decides where a record applies:

| Scope | Applies to |
| --- | --- |
| `team` | Every repository |
| `repository` | One repository (`owner/name`) |
| `paths` | Path globs inside one repository (literal characters, `?`, `*` and whole-segment `**`; character classes and `{a,b}` are refused) |

**Relations** link records by id: `supersedes`, `depends_on`, `blocks`, `derived_from`.

## Revisions and the digest guard

Every write creates a revision that replaces the whole content. Its digest is the SHA-256 of the canonical JSON of `{ recordId, kind, content }`, with tags, paths and relations sorted, so two writes that mean the same thing have the same digest.

`revise` and `retire` must name the digest the writer last read (`expect`). If the record has changed since, the write is refused with `stale_revision` and the current digest. Over the API this is a `409`. Nobody overwrites a revision they never saw.

Other rules from the domain:

- **Retiring** keeps a record readable but removes it from search and packs. Retiring a replacement restores what it replaced.
- **Superseding** removes the target from search and packs, so it needs at least the authority to write the target: a note can supersede a note, never a convention, decision, spec, runbook or run summary (`maySupersede`).
- **Agents** may write only notes and run summaries that name their own run, with no `supersedes` relation. Agent-written text is marked line by line when it is packed into a prompt.

## Who may write

| Mode | Rule |
| --- | --- |
| Solo (no directory) | A person or the system may write any record. An agent may write notes and run summaries of its own run. An effector may write nothing. |
| Team (directory configured) | A person needs the directory permission `accessFor` names: `work_items.create` for a note or a path reservation, `runs.act_any` for a run summary, `workflows.propose` for a convention, decision, spec or runbook (these reach every agent's prompt). Reading needs `read`. |

## How a context pack is built

For each agent attempt, the coordinator builds the pack when it builds the attempt's request, so a remote worker's prompt contains it too (`wireContextPrompt` in [`up-context-prompt.ts`](../packages/cli/src/up-context-prompt.ts)):

1. **Budget.** The task profile's `spec.context.budget_tokens`, or 4,000 tokens when the stage has no profile, capped at 200,000. The `# Context` heading and fence overhead are subtracted first, so the whole section fits the budget. The issue text and stage instructions are never trimmed to make room.
2. **Kinds.** If the profile sets `spec.context.include`, only those kinds are packed: `decisions`, `specs`, `conventions`, `runbooks`, `notes`, `related_runs` (run summaries).
3. **Order** (`assemblePack` in [`packages/context/src/pack.ts`](../packages/context/src/pack.ts)): pinned texts, seed records, what the seeds depend on, derive from or are blocked by (up to two hops), then conventions, decisions, specs and runbooks whose scope applies to the repository and paths, then a few related run summaries and notes. Inside a group, the narrower scope comes first.
4. **Exclusions are explained.** Everything left out is listed with a reason: `over_budget`, `over_limit`, `retired`, `superseded` or `missing`.
5. **Redaction.** Titles and bodies pass through the coordinator's secret guard before budgeting, so a credential cannot be cut in half and leak.
6. **Determinism.** The same log position and request always produce the same pack and digest, and the pack names the position it was read at.

Tokens are estimated as a third of the UTF-8 bytes, which overestimates on purpose. Link a record from the submitted work item's body, for example `[Tenant isolation decision](/context/dec_tenant_rls)`, to seed its pack. The coordinator resolves the ID locally and checks the record's repository and the profile's included kinds.

On the coordinator, open **Trace → Context provenance** in Run Detail to see the IDs and revisions saved in each recorded dispatch request. A retry has its own pack, so it can show a newer revision of the same record.

### Intent briefing

Alongside the pack, an attempt gets an `# Intent briefing` section listing other live runs that hold path reservations overlapping its own paths in the same repository: paths and holder ids only, never bodies or private titles. It is capped at 10 entries and 32 paths per entry. Path reservations are advisory leases with a deadline; they do not block writes.

## Team mode: one coordinator, read-only replicas

In team mode, one coordinator writes the log for the whole team. Context records are events on that log (streams `context:record:<id>` and `context:paths:<repository>`), so they replicate with everything else.

- **Coordinator.** The context domain runs inside the same engine as runs and the directory, so one engine writes every stream. Writes are checked against the directory as above.
- **Replicas.** A replica ingests the same `context:` events and serves reads of its own copy (`replicaContext` in [`up-context.ts`](../packages/cli/src/up-context.ts)). Every context write on a replica is refused (`not-authority`); the server answers any POST on a replica with `403 read_only_replica`.
- **Reading as of a position.** A log position is the same on the coordinator and every replica, so a pack or search can be reproduced exactly from any copy.

Replica access and setup are in the [Team Quickstart](team-quickstart.md).

## Using it

**Web app.** In team mode, **Context** in the navigation (`/context`, `/context/<recordId>`) searches records by words, kinds, tags and repository, shows a record with its revisions, and creates, revises and retires records according to your permissions.

**API.** `GET /api/v0/context` searches (`kind`, `path`, `tag`, `repo`, `level`, `run`, `q`, `retired`, `superseded`, `limit` up to 100, `cursor`); `POST /api/v0/context` creates a record. `GET /api/v0/context/:id` reads one record with its revisions; `POST /api/v0/context/:id` revises or retires it and must carry `expect`, the digest the writer read.

Example revise request (labelled example, not a captured response):

```http
POST /api/v0/context/dec_tenant_rls HTTP/1.1
Content-Type: application/json

{
  "kind": "revise",
  "expect": "sha256:4be8…",
  "content": {
    "scope": { "level": "repository", "repository": "acme/web" },
    "title": "Use row-level security for tenant isolation",
    "body": "…",
    "tags": ["database", "security"]
  }
}
```

The exact request and response types are `ContextRecordChange` and `ContextWriteResponse` in [`packages/contracts/src/api.ts`](../packages/contracts/src/api.ts).

**Search limits.** At most 100 hits a page (20 by default); hits carry a one-line snippet, never the body; query text is capped at 256 characters and its first 8 distinct words.

## Not included

- No embeddings and no full-text index: search scans the records in the current view.
- No review step for agent-written records.
- No collaborative (CRDT) editing.

## Related

- [Team Quickstart](team-quickstart.md): coordinator, workers, replicas and the directory.
- [Approvals](approvals.md): how directory roles and identities feed separation of duties.
- [Config Studio](config-studio.md): editing `.factory/`, including task profiles that set context budgets.
