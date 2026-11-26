# ADR-0015: Users, roles and identity

- **Status:** proposed
- **Date:** 2026-11-25 (revised in P2-00b after the [P2-R0 review](../reviews/p2-r0-design.md), and in P2-00c after the [P2-R0b re-check](../reviews/p2-r0b-recheck.md), to match P2-03 as built)
- **Task:** P2-00, P2-00b, P2-00c · **Author:** design agent, Claude Opus 5.5
- **Plan sections:** docs/architecture-plan.md §2.3 (approvals, separation of duties, channels), §5.6 (principals), §5.9 (WhoIs, tagged nodes), §5.10 (Slack cards re-check identity), §3.3 (team policy on the coordinator)
- **Related:** ADR-0005 (WhoIs and capability maps), ADR-0013 (sync roles), ADR-0014 (workers)

## Question

Phase 2 puts several people on one factory. Who are they, and what may each do?

- Where do their identities come from: GitHub, Tailscale WhoIs, Slack, Linear, the solo owner?
- How does the factory know that the Slack user who taps "Approve" is the GitHub user who opened the issue, so separation of duties holds across channels?
- How do `role:x` references in approval policies resolve?
- How does solo mode stay the zero-config default?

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
- **The run decider has its own identity checks** outside `packages/approvals` (`packages/workflow/src/decide.ts`):
  - `isSteerer` and `requireSteerer` (the requester, the initiator or the owner);
  - `requireOverride` (separation of duties for waivers, and the override actors);
  - the escalation's exclusions.
- **Intake admission** ranks GitHub repository roles (`read` … `admin`). It decides who may start work from GitHub.
- **The approval channels** are `web`, `github_review`, `slack`, `teams`, `mobile_push`. `Coordinator.act(…, via)` takes the channel from trusted code only.
- **WhoIs** gives a user node's `loginName` and a tagged node's tags and capability map (ADR-0005). Headscale carries app capabilities through.
- **factory-net's `expose`** forwards a tailnet port to a loopback TCP target or a Unix socket, and overwrites `Factory-Net-Remote-Addr` on what it forwards (`go/factory-net/internal/api/expose.go`). A local process can still reach a loopback TCP target directly, with any header it likes.

## Options considered

| Option | For | Against |
| --- | --- | --- |
| **A directory on the coordinator, kept as events** (chosen) | Audited and replicated like everything else; one place to bind every channel's identity; admins edit it through the API and the CLI; works without a tailnet | A new event family and an admin surface to build |
| Roles in the tailnet policy only (app capabilities) | Already flows through WhoIs, on Headscale too | Only for tailnet users; can't name Slack or Linear identities; admins would edit the tailnet's ACLs to change a factory role. Kept as an input for *nodes* (ADR-0013), not people |
| Roles in `.factory/` in the repository | Reviewed like config | A pull request could grant its author a role; one coordinator serves several repositories |
| GitHub repository permissions as roles | No setup; Phase 1 admission uses them | Can't tell an approver from a maintainer; needs a GitHub account for everyone, so a PM who files work from Linear or Slack has none |
| Directory ids equal to GitHub logins (the first design) | Phase 1 events keep meaning the same user | A user with no GitHub identity bound, or one whose login was renamed and then taken, shares a principal with a stranger, who inherits their roles (P2-R0 H9) |

## Decision

**GO WITH CONDITIONS:** team mode adds a directory on the coordinator: users, their roles, their bound identities and every earlier binding, and groups. Solo mode has no directory and behaves exactly as in Phase 1.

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
| `read_restricted` (restricted artifacts, directory identities, a full replica) | | | | ✓ | ✓ |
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
| `POST runs/:id/actions` `answer`, `guide`, `retry`, `cancel` | `runs.act_own` on a run whose recorded requester is exactly the viewer; `runs.act_any` otherwise |
| `… decide` | `approvals.decide`, then the policy's eligibility and exclusions. A requester may still `reject` their own request with a reason (withdraw, `viewer.canWithdraw`) |
| `… rerun_gate`, `waive_gate`, `resolve_gate` | `gates.operate`. A waiver's override actor is a maintainer or admin |
| `… revert` | `runs.revert` |
| `GET users` | `read`: `view: "public"` (`PublicDirectory`, no identities); with `read_restricted`, `view: "full"` |
| `POST users` (`DirectoryCommand`) | `directory.manage` |
| `GET nodes` | `runs.act_any` (maintainers) |
| `factory team init` | the coordinator host's owner, on the owner socket; creates the directory with them as admin |
| `factory login` | the owner socket: prints a one-time code that opens a browser session as the owner |
| `factory team add`, `role`, `bind`, `unbind`, `deactivate`, `group` | `directory.manage`, through the API |
| Node join tokens and forgetting nodes (Wave 2) | `nodes.manage` |
| `factory replica --rebuild` | a shell on the replica: it only rewrites the replica's own copy |
| `factory connect <server>` (2c) | `work_items.create` for one's own connection; `connections.manage` for the team's |
| `factory findings` | `read` |
| `factory gate run`, `validate`, `plan`, `explain`, `simulate`, `replay`, `init`, `schemas` | none: they read files or a copy of a store |
| `factory up`, `worker`, `replica` | none: the host's operator runs them; the node's grants decide what it may do (ADR-0013) |

On a replica, every POST answers 403 `read_only_replica`, whatever the role.

### Principal ids (H9)

- **A directory user is `user:<id>`, and the id always contains `.` or `_`** (`alice.chen`, `ops_bot`). `UserId` in `user.schema.json` enforces it. GitHub logins can contain neither, so a directory id is never a GitHub login, and no outsider's principal can name a directory user.
- **Ids never change.** A rename changes `displayName`.
- **An identity the directory doesn't bind is an identity principal:**
  - a GitHub login stays `user:<login>`, exactly as in Phase 1, so every Phase 1 event keeps its meaning and no history is rewritten;
  - anything else is `user:<kind>/<id>`: `user:slack/T0ACME42/U0BOB`, `user:linear/<org>/<user>`, `user:tailnet/alice@example.com`. The `/` keeps it apart from both other forms.
- **Identity principals never hold roles, bound or not.** `DirectoryView.roles` gives roles only to `user:<directory id>`. Every edge resolves an identity before anything is recorded or checked.
- **Stable subjects (H9, problem 8).** A login can be renamed and then registered by someone else; the provider's own id for the account can't. Each identity kind's stable subject is:
  - GitHub: the numeric `id`;
  - tailnet: the user `id` WhoIs reports (`UserProfile.ID`), added to `TailnetIdentity` in P2-00c as decimal text;
  - Slack: the team and user ids;
  - Linear: the organization and user UUIDs.
- **A privileged user is reached only by a stable subject.** A privileged user is one holding admin, maintainer or approver.
  - The directory refuses a binding without its stable subject for a privileged user, and refuses to make a user privileged while one of their bindings lacks it (`unstable_identity`).
  - `resolve` reaches a privileged user only when both the binding and the incoming identity carry the stable subject and it matches. Otherwise the identity resolves to its identity principal, which holds no role.
  - A requester's or viewer's login-only binding still resolves, when exactly one user has that login. Every binding, login-only ones included, still counts for exclusions.
  - P2-03's `stableSubject` refuses tailnet bindings for privileged users until it reads the new `id`, filled from WhoIs by the server (P2-21).
- **Edges keep the stable subject.** The GitHub review bridge passes the reviewer's numeric account id, which GitHub sends on every review (P2-03). Intake passes the sender's id from the webhook or poll. The server passes WhoIs's user id.
- **Identities are resolved at the edge.** Every channel resolves its identity to a principal through `DirectoryView.resolve` (`packages/workflow/src/contract.ts`) before anything is recorded.

### Where identities come from (H8)

| Channel | Proof | Identity |
| --- | --- | --- |
| Solo mode, loopback | The server binds loopback; whoever reaches it is the host's owner, as in Phase 1. Solo mode assumes a single-user machine | `--owner` |
| Team mode, the CLI on the coordinator host | The owner's 0600 Unix socket in their state directory. Plain loopback proves nothing in team mode: any local process can reach it | The directory's `owner` |
| Team mode, the browser on the coordinator host | A session cookie opened with a one-time code from `factory login` (on the owner socket) | The directory's `owner` |
| A replica's own server, on its owner's machine | The replica's owner socket (CLI), or a session from `factory login` on that socket (browser). Never plain loopback TCP: any local process reaches it (problem 9) | The replica's owner |
| Web or CLI over the tailnet | WhoIs on the request's tailnet address. The browser listener behind factory-net is a 0600 Unix socket only factory-net connects to, so `Factory-Net-Remote-Addr` comes only from factory-net. The loopback TCP listener ignores that header | `tailnet` login and user id of a user node. A tagged node is never a person: 403 `not_a_person` |
| Web elsewhere (`https`, Wave 3) | GitHub user authorization through the factory's GitHub App, then a session cookie | `github` login and id |
| GitHub: a review, a label, an assignment, an issue | The login and numeric id GitHub reports on the event | `github` |
| Slack: a card's button, a slash command | The interaction's team and user ids, over an authenticated Socket Mode connection or a signed request | `slack` |
| Linear: an issue created or assigned | The webhook's actor (`actor=app` is the factory's own app user) | `linear` |

- **A device is not a person.** WhoIs proves which device sent a request, and any process on that device can send one. Phase 2 keeps human authority from reaching untrusted code on a device:
  - Agent code runs in sandboxes whose egress is default-deny, and which reach only the relay's two path prefixes (ADR-0014). It never reaches the browser API.
  - A person's own machine may be a worker only with such providers. A worker offering any other provider must be a tagged node, which has no person's identity.
  - Other processes the person runs on their own machine act with their authority, as their SSH keys do. That is the person's own trust decision.

### Binding identities

- **An admin binds:** `factory team bind priya.nair --slack T0ACME42/U0PRIYA7`, recorded as `user.identity_bound` with `provedBy: "admin"`. A privileged user's binding must carry its stable subject (`unstable_identity` otherwise).
- **A person can bind their own (Wave 3, P2-31).**
  1. In Slack, `/factory link` gives a one-time code (10 minutes, single use).
  2. They enter it in the coordinator's web UI over the tailnet, where WhoIs already proves who they are.
  3. It is recorded with `provedBy: "link"`.
- **One identity names at most one user at a time.** Moving one means unbinding it first, which is recorded.
- **Every binding is kept.** The directory's projection keeps each identity's whole history: who it was bound to, and from when to when.

### Separation of duties across channels (H9, problem 8)

- **The past only ever excludes; only the present grants.**
- **Exclusions compare people by every alias they have ever had.**
  - `DirectoryView.aliases(p)` is every principal that has named the same person:
    - the principal itself;
    - for an identity principal, each user it was ever bound to;
    - for a user, each identity principal ever bound to them.
  - `samePerson(a, b)` is true when their aliases meet. It is an exclusion check only.
  - Every exclusion uses `samePerson`. So a rebinding can only add exclusions, never remove one: if an identity moved from Priya to Dev, a run it requested excludes both.
- **Ownership is exact.** `runs.act_own` holds only when the actor is exactly the requester recorded on the run: the immutable principal on `work_item.created`, resolved at intake. Never through an alias. So when a Slack identity moves from Priya to Dev, their aliases meet forever, but Dev gets nothing on Priya's runs. Before P2-00c, `can` decided `runs.act_own` with `samePerson`, and it did.
- **The proof is checked again inside the action's transaction.** The server attaches what it authenticated (`DirectoryAuthentication`: an identity, or the owner socket or session) to the action (`Coordinator.act`'s `via.authenticatedBy`), to an approval decision (`ApprovalDecisionInput.authenticatedBy`), and to a directory command (`AuthenticatedDirectoryCommand`). No request body can carry it.
  - The decider re-resolves it against the directory projection it reads in that transaction (`DirectoryView.authenticatedPrincipal`, `canActAs`). It refuses when the proof no longer names the actor: a binding moved, or a role was revoked, between authentication and decision.
  - An approval decision is also refused when the proof's kind doesn't match its channel: a GitHub review needs a GitHub identity, a Slack card a Slack one.
- **Phase 1 principals map explicitly.** A Phase 1 event's `user:alice` is the GitHub identity `alice`, so it is the same person as every user that login was ever bound to.
  - This over-excludes when a login was renamed and then taken by someone else. That fails closed.
- **Cross-channel independence needs an established requester.**
  - Only directory users hold `approvals.decide`, so every approver is an established identity.
  - Requesters from Slack and Linear must be directory users with the requester role. `Directory.defaultRole` can only be `viewer`.
  - So when the requester and the approver use different channels, the factory compares two directory users, and their bindings say whether they are one person.
  - GitHub admission keeps Phase 1's repository-role rule, so a GitHub requester may be unbound: an identity principal. When the policy excludes the requester, a decision about such a run counts only from the requester's own channel, where accounts compare directly as in Phase 1: a GitHub review for a GitHub login, a Slack card for a Slack identity. A decision from any other channel is refused (`not_eligible`, "Cross-channel separation of duties needs a requester bound at intake"), and the UI says to bind the requester or decide on GitHub (P2-03, `independentChannel`).
- **Decided in the command's transaction.** The run domain and the directory run in one engine (`composeDomains`, ADR-0013). The run decider reads the directory's projection in the transaction that decides the command. Roles, deactivations, bindings, the proof and exclusions are therefore current for every command, on every channel; a revocation takes effect at the next command. This covers `packages/approvals` (P2-03, built) and the decider's own checks (`isSteerer`, `requireOverride`, escalation, and `canActAs` for every action). The decider's part is engine-lane work (P2-24, Wave 2).
- **The bot stays its own account** (`accountKey`), so the factory can't come back as its own reviewer.
- **Chat and push channels re-check on the server.** The Slack card sends the decision through `Coordinator.act(…, via: { channel: "slack" })`, which runs the same policy, eligibility, exclusions and binding checks as the web. Windmill's chat buttons skipped this; §5.10 names it as the failure to avoid.
- **An unbound Slack user who taps Approve is refused** and offered the link. A card never decides for someone the directory doesn't know.

### `role:x` in approval policies

- **Team mode.** `role:approver` resolves to every active user holding approver, with implications expanded, so maintainers and admins too. The engine passes these in `ApprovalOpenInput.resolverInputs.roles`, built from `DirectoryView.expand("role:<name>")`. Exclusions and quorum matching then apply as for any other approvers.
- **Solo mode is unchanged** (L2). `resolverInputs.roles` is absent, and `role:` references stay unresolved exactly as in Phase 1, so a pre-existing policy takes the same fallback it took before. P2-03 adds a fixture with a Phase 1 policy that names `role:approver`, and checks that its fallback is unchanged.
- **`team:x` and `group:x` both resolve to the directory group `x`.** A group mirroring a GitHub team uses its `org/slug` id, as CODEOWNERS writes it. `resolverInputs.teams` is filled from the groups.

### Solo mode stays the default

- **No directory, no change.** Everything behaves as in Phase 1:
  - the owner (`--owner`, or the GitHub App installer) may do everything over loopback;
  - roles aren't checked for anyone else, so a GitHub review by a code owner counts when the policy makes them eligible;
  - `role:` references stay unresolved.
- **`factory team init` switches a coordinator to team mode.** It runs on the owner socket and takes the owner's directory id (`--id alice.chen`). It binds the owner's GitHub login and id, and records `directory.initialized` with the owner as the first admin. From then on the directory is authoritative. Nothing changes until someone runs it.
- **`me` says which mode.** `MeResponse.mode` is `solo` or `team`, so the web app shows team screens only when there is a team.

### People the directory doesn't list

- **By default they are refused (401).** `Directory.defaultRole: viewer` lets anyone who reaches the coordinator's API read: anyone on the tailnet, or anyone with a GitHub login once sessions exist. It can't let them start work or decide.
- **GitHub admission keeps its own rule.** A GitHub requester's admission still follows the source's `admission` (repository roles), as in Phase 1. Slack and Linear sources admit only directory users with the requester role.

### Restricted data (H10, problem 9)

- **`read_restricted` is for maintainers and admins.** It covers restricted artifacts, directory identities, and holding a full replica (ADR-0013). Whoever holds the log can read all of it, so the three go together.
- **A replica serves only its owner, and proves it.** Its server answers on the replica's owner socket and to `factory login` sessions opened on it, never on plain loopback TCP and never on the tailnet. A local process without the owner's socket gets nothing from the replica's copy.

### Event disclosure (problem 9)

The coordinator's routes that return events filter them per event, for viewers who may `read` but not `read_restricted`. Filtering a response can't take bytes out of a replica, which is why viewers get none (ADR-0013); for the coordinator's own API it is exactly what keeps the promise.

| Event type | What a viewer without `read_restricted` gets (`EventDisclosure`) |
| --- | --- |
| `user.identity_bound`, `user.identity_unbound` | `omitted` |
| `directory.initialized`, `user.added` | `identities_removed`: the payload's `user.identities` is `[]` |
| Every other type | `as_stored`. Restricted artifacts' bytes stay behind `GET blobs/:hash`, which checks `read_restricted`; their manifests hold no content |

- **The table is data.** P2-03 exports it beside the permission table (`EventDisclosureRule[]` in `api.ts`); P2-21 applies it; a test generated from this table checks both.
- **It applies to every route that returns events:** `GET events`, `GET runs/:id/events`, SSE on both, and any cached read.
- **It is decided per event, as the event is sent,** with the viewer's roles as the directory stands after that event, not as it stood when the stream opened.
  - A `user.identity_bound` that arrives on an SSE stream a viewer already holds open is omitted for them.
  - A viewer who loses `read_restricted` mid-stream gets the redacted forms from the next event on.
  - A viewer who loses `read` has the stream closed.
- **Gaps are harmless.** SSE ids stay the stored event ids. An omitted event leaves a gap a client never needs to fill: `Last-Event-ID` resumes after the id it names, on the coordinator or a replica alike.
- **A per-artifact list of who may read** (`ArtifactDecl.sensitivity: restricted` says "roles the project names") is an open question. Without that list, only maintainers and admins read restricted artifacts.

### The directory's events (added by P2-03)

All are in the stream `directory`, by the admin who acted (or the owner, for `directory.initialized`). Payloads use `user.schema.json`'s definitions.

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
| `directory.default_role_set` | `role` (`viewer` or null) |

The decider refuses (`DirectoryRefusal`):

- a duplicate id, or an identity bound to another user now (`duplicate`);
- an unknown user;
- a group with an unknown member;
- any change that leaves no active admin.

## Consequences

- **New contracts:**
  - `user.schema.json`: `User`, `Role`, `Identity` (with `TailnetIdentity.id` from P2-00c), `Group`, `Directory`, `PublicUser`, `PublicDirectory`;
  - `DirectoryView` (`aliases`, `samePerson`, and the optional `authenticatedPrincipal` and `canActAs`), `ApprovalDecisionInput.authenticatedBy`, `Coordinator.act`'s `via.authenticatedBy` and `resolverInputs.roles` in the workflow contract;
  - `MeView`, `AccessAction`, `AuthChannel` (`owner_socket`, `owner_session`), `AccessError`, `DirectoryAuthentication`, `DirectoryResponse` (`full` and `public`), `DirectoryCommand`, `AuthenticatedDirectoryCommand`, `DirectoryRefusal` (with `unstable_identity`), `EventDisclosure`, `EventDisclosureRule` and `TEAM_API_ROUTES` in `api.ts`.
- **New package `@agentrail/directory`** (P2-03): the domain, the view, `can`, and solo mode. The approvals package takes a `DirectoryView` and compares with `samePerson` (P2-03).
- **The run decider reads the directory in its transaction** (P2-24, the Wave 2 engine lane).
- **The server** (P2-21):
  - checks every route against `can`, and passes `authenticatedBy` to every action;
  - serves the owner socket and `factory login` sessions, on the coordinator and on a replica;
  - mounts its tailnet listener as a Unix socket behind `expose`, and ignores `Factory-Net-Remote-Addr` on loopback;
  - fills `TailnetIdentity.id` from WhoIs;
  - applies the event disclosure table to every event route and SSE.
- **The architecture plan's §5.6 "user" principal** should read: "a directory user (team mode) or a GitHub login (solo); every other identity is bound to one, or acts as an unprivileged identity principal".

### Conditions

1. **No principal is recorded unresolved.** Every edge (server, review bridge, Slack, Linear, intake) resolves through `DirectoryView`. A test per edge.
2. **Property test** (P2-03):
   - for any directory history, two identities ever bound to one user are one person for every exclusion;
   - identities never bound to a common user are never one person;
   - no identity principal ever has a role.
3. **Tagged nodes are never people.** The server refuses a person's action from one (403 `not_a_person`).
4. **The directory can't lose its last active admin.**
5. **Loopback is not the owner in team mode.** The server's tests (P2-21) send a forged `Factory-Net-Remote-Addr` to the loopback listener and an owner action without the owner socket or session, and both are refused. On a replica, a loopback GET without the owner socket or session is refused too.
6. **The present grants, the past excludes** (P2-03, built; P2-24 for the decider). A Slack identity moved from Priya to Dev excludes both from each other's approvals and gives Dev no `runs.act_own` on Priya's runs. A binding moved between authentication and decision makes the decision fail. A privileged binding without a stable subject is refused.
7. **Event disclosure** (P2-21). A viewer's open SSE stream omits a `user.identity_bound` that arrives on it; a test generated from the table above covers every row.

## Not verified

- **WhoIs login names.** What they look like on Tailscale's hosted control plane, for GitHub-backed tailnets (`alice@github`?), and whether they survive a rename.
- **Slack Enterprise Grid ids** (`E…` and `W…`), and Socket Mode interaction payloads in a Grid org.
- **Linear webhook actors.** Whether Linear's webhook `actor` is present for every event the factory uses. The ids are assumed to be UUIDs (`user.schema.json`).
- **GitHub App user authorization for web sessions.** It needs the App's client secret; P1-11's manifest flow is assumed to return it.

## Open questions

- **Restricted artifacts:** should `ArtifactDecl` gain `restricted_to: [PrincipalRef]`?
- **Approval overrides:** should a group (`team:sre`) be allowed to act as an approval policy's override actor without the maintainer role?
- **"Per-team budgets":** Phase 2 reads this as budgets on directory groups (a run counts against the groups owning its repository), plus factory.yaml's existing repository budgets. Is a team-wide total for the whole coordinator also wanted (team policy, §3.3)?
- **Requesters from Slack without a binding:** refusing them is the safe default. Should an admin be able to allow it per source, for low-tier work that needs no approval?
