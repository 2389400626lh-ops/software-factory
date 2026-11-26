# ADR-0015: Users, roles and identity

- **Status:** proposed
- **Date:** 2026-11-25
- **Task:** P2-00 · **Author:** design agent, Claude Opus 5.5
- **Plan sections:** docs/architecture-plan.md §2.3 (approvals, separation of duties, channels), §5.6 (principals), §5.9 (WhoIs, tagged nodes), §5.10 (Slack cards re-check identity), §3.3 (team policy on the coordinator)
- **Related:** ADR-0005 (WhoIs and capability maps), ADR-0013 (sync roles), ADR-0014 (workers)

## Question

Phase 2 puts several people on one factory. Who are they, and what may each do? Where do their identities come from: GitHub, Tailscale WhoIs, Slack, Linear, the solo owner? How does the factory know that the Slack user who taps "Approve" is the GitHub user who opened the issue, so separation of duties holds across channels? How do `role:x` references in approval policies resolve? And how does solo mode stay the zero-config default?

## What exists

- **Principals.**
  - `Principal { kind: user|team|bot|system, id, displayName? }`;
  - `PrincipalRef` `user:|team:|group:|role:<id>` (`common.schema.json`).
  - In Phase 1 a person's `id` is their GitHub login. The `--owner <login>` flag makes the owner's web actions, labels and reviews one person.
- **Approvals** (`packages/approvals`):
  - four exclusions (requester, initiator, agent, last pusher);
  - quorum by maximum matching;
  - comparisons by `principalKey` (kind plus lowercased id) and `accountKey` (a user and a bot with one login are one account);
  - `expandRef` answers "roles can't be resolved yet" for `role:` (`resolve.ts`);
  - the team resolver reads `resolverInputs.teams`, which today has no source.
- **Intake admission** ranks GitHub repository roles (`read` … `admin`). It decides who may start work from GitHub.
- **The approval channels** are `web`, `github_review`, `slack`, `teams`, `mobile_push`. `Coordinator.act(…, via)` takes the channel from trusted code only.
- **WhoIs** gives a user node's `loginName` and a tagged node's tags and capability map (ADR-0005). Headscale carries app capabilities through.

## Options considered

| Option | For | Against |
| --- | --- | --- |
| **A directory on the coordinator, kept as events** (chosen) | Audited and replicated like everything else; one place to bind every channel's identity; admins edit it through the API and the CLI; works without a tailnet | A new event family and an admin surface to build |
| Roles in the tailnet policy only (app capabilities) | Already flows through WhoIs, on Headscale too | Only for tailnet users; can't name Slack or Linear identities; admins would edit the tailnet's ACLs to change a factory role. Kept as an input for *nodes* (ADR-0013), not people |
| Roles in `.factory/` in the repository | Reviewed like config | A pull request could grant its author a role; one coordinator serves several repositories |
| GitHub repository permissions as roles | No setup; Phase 1 admission uses them | Can't tell an approver from a maintainer; needs a GitHub account for everyone, so a PM who files work from Linear or Slack has none |

## Decision

**GO WITH CONDITIONS:** team mode adds a directory on the coordinator: users, their roles, their bound identities, and groups. Solo mode has no directory and behaves exactly as in Phase 1.

### Roles

There are five roles, and they imply others:

- admin ⇒ maintainer
- maintainer ⇒ approver and requester
- approver ⇒ viewer
- requester ⇒ viewer

A user lists only the roles granted; readers expand them. A typical engineer is `[requester, approver]`.

| `AccessAction` (`api.ts`) | viewer | requester | approver | maintainer | admin |
| --- | :-: | :-: | :-: | :-: | :-: |
| `read` | ✓ | ✓ | ✓ | ✓ | ✓ |
| `read_restricted` | | | | ✓ | ✓ |
| `work_items.create` | | ✓ | | ✓ | ✓ |
| `runs.act_own` | | ✓ | | ✓ | ✓ |
| `runs.act_any` | | | | ✓ | ✓ |
| `approvals.decide` | | | ✓ | ✓ | ✓ |
| `runs.revert` | | | ✓ | ✓ | ✓ |
| `gates.operate` | | | | ✓ | ✓ |
| `workflows.propose` | | | | ✓ | ✓ |
| `directory.manage`, `team_policy.manage`, `connections.manage`, `nodes.manage` | | | | | ✓ |

**`approvals.decide` is necessary, not sufficient.** The policy still decides who is eligible, and separation of duties still excludes the requester, the initiator, the agent and the last pusher. A code owner without the approver role is dropped from the eligible set with a note ("bob is a code owner but has no approver role"), before the policy's fallback applies.

### The API and the CLI

| Route or command | Needs |
| --- | --- |
| `GET health` | nothing (it says only what the node is) |
| `GET me` | any identity (401 without one) |
| `GET runs`, `runs/:id`, `inbox`, `ledger`, `events`, `runs/:id/events`, `work-items`, `workflows` | `read` |
| `GET blobs/:hash` | `read`; `read_restricted` for a restricted artifact |
| `POST work-items`, `POST estimate` | `work_items.create` |
| `POST runs/:id/actions` `answer`, `guide`, `retry`, `cancel` | `runs.act_own` on a run the viewer requested; `runs.act_any` otherwise |
| `… decide` | `approvals.decide`, then the policy's eligibility and exclusions. A requester may still `reject` their own request with a reason (withdraw, `viewer.canWithdraw`) |
| `… rerun_gate`, `waive_gate`, `resolve_gate` | `gates.operate`. A waiver's override actor is a maintainer or admin |
| `… revert` | `runs.revert` |
| `GET users` | `read`; identities are shown only with `directory.manage` |
| `POST users` (`DirectoryCommand`) | `directory.manage` |
| `GET nodes` | `runs.act_any` (maintainers) |
| `factory team init` | the coordinator host's owner (loopback); creates the directory with them as admin |
| `factory team add`, `role`, `bind`, `unbind`, `deactivate`, `group` | `directory.manage`, through the API |
| `factory coordinator promote`, `orphans`; node join tokens (Wave 2) | `nodes.manage`, and a shell on the standby |
| `factory connect <server>` (2c) | `work_items.create` for one's own connection; `connections.manage` for the team's |
| `factory findings` | `read` |
| `factory gate run`, `validate`, `plan`, `explain`, `simulate`, `replay`, `init`, `schemas` | none: they read files or a copy of a store |
| `factory up`, `worker`, `replica` | none: the host's operator runs them; the node's grants decide what it may do (ADR-0013) |

On a replica, every POST answers 403 `read_only_replica`, whatever the role.

### Principal ids

- **A directory user is `user:<id>`.** The id is either:
  - the user's GitHub login, lowercased, when they have a GitHub identity; or
  - a local id containing `.` or `_` (`priya.nair`), when they don't.
- **The two forms never collide.** GitHub logins can't contain `.` or `_`, so a local id can never be mistaken for some outsider's login. `UserId` in `user.schema.json` enforces both forms.
- **A GitHub login the directory doesn't list stays `user:<login>`,** exactly as in Phase 1. Every Phase 1 event keeps its meaning, and no history is rewritten.
- **Any other unbound identity is `user:<kind>/<id>`:** `user:slack/T0ACME42/U0BOB`, `user:linear/<org>/<user>`, `user:tailnet/alice@example.com`. The `/` keeps it apart from both other forms. Such a principal can be a requester, if admission allows, but never holds a role.
- **Identities are resolved at the edge.** Every channel resolves its identity to a principal before anything is recorded, through `DirectoryView.resolve` (`packages/workflow/src/contract.ts`). Comparisons then need no knowledge of channels.

### Where identities come from

| Channel | Proof | Identity |
| --- | --- | --- |
| Web or CLI on the coordinator host (loopback) | The server binds loopback; whoever reaches it is the host's owner | The directory's `owner` (solo mode: `--owner`) |
| Web or CLI over the tailnet | WhoIs on the request's tailnet address (factory-net overwrites `Factory-Net-Remote-Addr`) | `tailnet` login of a user node. A tagged node is never a person: 403 `not_a_person` |
| Web elsewhere (`https`, Wave 3) | GitHub user authorization through the factory's GitHub App, then a session cookie | `github` login |
| GitHub: a review, a label, an assignment, an issue | The login GitHub reports on the event | `github` login |
| Slack: a card's button, a slash command | The interaction's team and user ids, over an authenticated Socket Mode connection or a signed request | `slack` |
| Linear: an issue created or assigned | The webhook's actor (`actor=app` is the factory's own app user) | `linear` |

### Binding identities

- **An admin binds:** `factory team bind priya.nair --slack T0ACME42/U0PRIYA7`, recorded as `user.identity_bound` with `provedBy: "admin"`.
- **A person can bind their own (Wave 3, P2-31).**
  1. In Slack, `/factory link` gives a one-time code (10 minutes, single use).
  2. They enter it in the coordinator's web UI over the tailnet, where WhoIs already proves who they are.
  3. It is recorded with `provedBy: "link"`.
- **One identity names at most one user.** Moving one means unbinding it first, which is recorded.
- **An unbound Slack user who taps Approve is refused** and offered the link. A card never decides for someone the directory doesn't know.

### Separation of duties across channels

- **One canonical id, every channel.** The approvals implementation is built with a `DirectoryView` and compares canonical principals. Approvals bound before an identity was bound still compare right: `canonical` maps `user:slack/T0ACME42/U0PRIYA7` to `user:priya.nair` once that identity is bound.
- **The parties are recorded resolved at intake,** so new runs need no mapping. `canonical` covers runs that started earlier.
- **The bot stays its own account** (`accountKey`), so the factory can't come back as its own reviewer.
- **Chat and push channels re-check on the server.** The Slack card sends the decision through `Coordinator.act(…, via: { channel: "slack" })`, which runs the same policy, eligibility, exclusions and binding checks as the web. Windmill's chat buttons skipped this; §5.10 names it as the failure to avoid.

### `role:x` in approval policies

- **`role:approver` resolves to every active user holding approver,** implications expanded, so maintainers and admins too. The engine passes these in `ApprovalOpenInput.resolverInputs.roles`, built from `DirectoryView.expand("role:<name>")`. Exclusions and quorum matching then apply as for any other approvers.
- **`team:x` and `group:x` both resolve to the directory group `x`.** A group mirroring a GitHub team uses its `org/slug` id, as CODEOWNERS writes it. `resolverInputs.teams` is filled from the groups.

### Solo mode stays the default

- **No directory, no change.** Everything behaves as in Phase 1:
  - the owner (`--owner`, or the GitHub App installer) may do everything over loopback;
  - roles aren't checked for anyone else, so a GitHub review by a code owner counts when the policy makes them eligible;
  - `role:admin`, `role:maintainer` and `role:approver` name the owner, and other `role:` references name nobody, so the policy's fallback applies.
- **`factory team init` switches a coordinator to team mode.** It records `directory.initialized` with the owner as the first admin. From then on the directory is authoritative. Nothing changes until someone runs it.
- **`me` says which mode.** `MeResponse.mode` is `solo` or `team`, so the web app shows team screens only when there is a team.

### People the directory doesn't list

- **By default they are refused (401).** `Directory.defaultRole` can make anyone who reaches the coordinator a `viewer` or a `requester`: anyone on the tailnet, or anyone with a GitHub login once sessions exist. It can never make them an approver or more; the schema allows only those two values.
- **GitHub admission keeps its own rule.** A GitHub requester's admission still follows the source's `admission` (repository roles), as in Phase 1. For Slack and Linear sources, admission requires the requester role in the directory, or `defaultRole: requester`.

### Restricted artifacts

- **`read_restricted` is for maintainers and admins,** and for `standby` nodes, so a standby holds the whole history.
- **A per-artifact list of who may read** (`ArtifactDecl.sensitivity: restricted` says "roles the project names") is an open question. Without that list, only maintainers and admins read restricted artifacts.

### The directory's events (added by P2-03)

All are in the stream `directory`, by the admin who acted (or the host's owner, for `directory.initialized`). Payloads use `user.schema.json`'s definitions.

| Type | Payload |
| --- | --- |
| `directory.initialized` | `owner` (`UserId`), `user` (`User`) |
| `user.added` | `user` |
| `user.updated` | `id`, `displayName` |
| `user.roles_set` | `id`, `roles` |
| `user.identity_bound` | `id`, `identity`, `provedBy` (`admin`, `link`, `github_login`) |
| `user.identity_unbound` | `id`, `identity`, `reason?` |
| `user.deactivated` / `user.reactivated` | `id`, `reason` (deactivate only) |
| `group.put` / `group.removed` | `group` / `id` |
| `directory.default_role_set` | `role` (`viewer`, `requester` or null) |

The decider refuses (`DirectoryRefusal`):

- a duplicate id;
- an identity bound to another user;
- a GitHub identity whose login isn't the id;
- a group with an unknown member;
- any change that leaves no active admin.

## Consequences

- **New contracts:**
  - `user.schema.json`: `User`, `Role`, `Identity`, `Group`, `Directory`;
  - `DirectoryView` and `resolverInputs.roles` in the workflow contract;
  - `MeView`, `AccessAction`, `AccessError`, `DirectoryCommand` and `TEAM_API_ROUTES` in `api.ts`.
- **New package `@agentrail/directory`** (P2-03): the domain, the view, `can`, and solo mode.
- **The server checks every route against `can`** (P2-21). The approvals package takes a `DirectoryView` (P2-03).
- **The architecture plan's §5.6 "user" principal** should read: "a directory user (team mode) or a GitHub login (solo); every other identity is bound to one".

### Conditions

1. **No principal is recorded unresolved.** Every edge (server, review bridge, Slack, Linear, intake) resolves through `DirectoryView`. A test per edge.
2. **Property test** (P2-03): for any directory and any two identities bound to one user, every exclusion treats the two as one person; for identities bound to different users, never.
3. **Tagged nodes are never people.** The server refuses a person's action from one (403 `not_a_person`).
4. **The directory can't lose its last active admin.**

## Not verified

- **WhoIs login names.** What they look like on Tailscale's hosted control plane, for GitHub-backed tailnets (`alice@github`?), and whether they survive a rename.
- **Slack Enterprise Grid ids** (`E…` and `W…`), and Socket Mode interaction payloads in a Grid org.
- **Linear webhook actors.** Whether Linear's webhook `actor` is present for every event the factory uses. The ids are assumed to be UUIDs (`user.schema.json`).
- **GitHub App user authorization for web sessions.** It needs the App's client secret; P1-11's manifest flow is assumed to return it.

## Open questions

- **Restricted artifacts:** should `ArtifactDecl` gain `restricted_to: [PrincipalRef]`?
- **Approval overrides:** should a group (`team:sre`) be allowed to act as an approval policy's override actor without the maintainer role?
- **"Per-team budgets":** Phase 2 reads this as budgets on directory groups (a run counts against the groups owning its repository), plus factory.yaml's existing repository budgets. Is a team-wide total for the whole coordinator also wanted (team policy, §3.3)?
