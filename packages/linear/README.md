# Linear app

`@agentrail/linear` uses a Linear OAuth token obtained with [`actor=app`](https://linear.app/developers/oauth-actor-authorization). The coordinator supplies a token provider, workspace UUID, and installed app user UUID. Keep refresh and signing credentials on the coordinator.

## Intake and polling

`createLinearSessionAdapter(installation)` extends P2-04's HMAC verification for Linear's [agent-session webhooks](https://linear.app/developers/agent-interaction). It checks the installed app and workspace in the signed body. Creation uses the session creator and the supplied prompt context. A follow-up uses the author and text of the prompt activity. Directory admission belongs to the shared matcher. An unbound actor or an actor without the requester role cannot start work.

Both transports emit `linear.agent_session_created` or `linear.agent_session_prompted`. The work item's external ID is the session UUID. The delivery ID adds the configured source ID to the stable session or prompt activity UUID. Retransmission metadata and changes to the issue do not affect that key. `event.issueId`, `event.team`, `event.assignee`, and `event.action` are available for matching when present. A stop signal does not start work.

`pollLinearSessions(client, window, signal)` reads a finite half-open time window, expressed in epoch milliseconds. It pages through new sessions and queries prompt activities by creation time, so a new prompt on an old session can still start work. It verifies the app actor and workspace on every page, and skips sessions of other apps or with no app user. Paging stops at the first result older than the window, so it expects Linear's newest-first order for `orderBy: createdAt` and fails the poll (`linear_bad_response`) on results out of that order. That order still needs the owner's live check. A polled creation uses the issue description and the source comment or session thread when available. Linear supplies the richer `promptContext` only in its creation webhook.

## Progress effects

| Effector | Stage parameters | Result |
| --- | --- | --- |
| `linear.comment` | `body` | `commentId` and the external URL |
| `linear.agent_activity` | `type` (`thought`, `response`, `error`, or `elicitation`) and `body` | `activityId` |

The effectors resolve the session from the work item and check its installation before writing. Comments go on the session's issue. Use a thought activity to acknowledge a session. Linear can mirror other activity types into its own comment thread, so account for that when choosing the workflow's notifications. [Linear interaction best practices](https://linear.app/developers/agent-best-practices)

Both effects declare `lookup` and derive a UUID from the installation and the factory effect's idempotency key. They look up the UUID, including archived records, before using the same UUID in the create mutation. A failed or incomplete lookup prevents a write. A read refused before the write (a missing token, HTTP 401 or 403) is reported as `linear_refused`; only the write's own refusal, which may be Linear rejecting an ID an earlier attempt created, is `outcome_unknown`. The GraphQL client shares its [rate-limit](https://linear.app/developers/rate-limiting) cooldown across polling and effects and leaves retries to the caller. ADR-0018 supplies the outbox ambiguity window and exhausted-retry handling. Uniqueness of a caller-supplied mutation ID and its visibility after commit still need the owner's live check.

## Wave 3 wiring

- Build one GraphQL client per OAuth installation and share it between polling and progress effects. Pass the coordinator's token provider and per-source webhook credentials.
- Pass the installed app's adapter to the shared intake matcher: `createPushIntake({ adapters: { [sourceId]: createLinearSessionAdapter(installation) }, ... })`. Configure one source per event type under that one source ID (`linear.agent_session_created`, `linear.agent_session_prompted`), each with its own workflow; they share the route's signing credential and `maxAge`. Use the same source ID for polling and webhook admission, so both transports give the same delivery ID and the session as the work item's external ID, and the first one admitted wins. Without the injected adapter the matcher uses P2-04's `linearAdapter`, which keys sessions by issue and can't take prompts. The older P2-04 issue-assignment route should not run in parallel for assignments handled by agent sessions.
- Use the shared admission store and `DirectoryView` for both transports. Replay pending admissions at startup. Schedule polling when the webhook is unavailable and persist the upper bound only after the batch is admitted. Factory rescans a five-minute overlap to allow for clock skew and delayed visibility. Retain admissions through the overlap. Use the returned retry time after rate limits. When an installation can see session history, set an explicit initial bound.
- Register `LINEAR_EFFECTOR_SHAPES` at workflow compilation and `createLinearEffectors` at execution. For multiple installations, dispatch to the client associated with the run's intake source. Schedule the first thought through the outbox after admission, allowing for Linear's five-second webhook response and ten-second activity acknowledgement targets. [Linear agent interaction](https://linear.app/developers/agent-interaction)
