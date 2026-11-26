# @agentrail/effectors

GitHub App writes for Milestone 1b. The coordinator registers the array returned
by `createEffectors({ client, owner, botLogin, runBaseUrl })` by effector name.
Supply a GitHub client backed by the App installation token provider, the
installation's repository owner, the App's bot login (such as `factory[bot]`),
and the Factory web app base URL. The same GitHub client serves REST and
GraphQL.

| Effector | Parameters | Result |
| --- | --- | --- |
| `github.open_pull_request` | Optional `readinessHeadline`. Requires a git change. | Draft PR or existing open PR for the change's head and base branches |
| `github.comment` | Required `body`, optional `number` defaulting to the GitHub issue or PR work item | Comment `id`, target `number`, and comment `url` |
| `github.mark_ready` | Optional PR `number` | Ready PR |
| `github.merge_pull_request` | Optional PR `number` and `method` (`squash` by default, `merge`, or `rebase`). Requires approval of the change. | PR with `status: "queued"` (with `queueEntryId` for a merge queue), or `status: "merged"` and `mergeSha` |
| `github.revert` | Source `pullRequest.number` (preferred) or `number`, and optional `reason` for the body | Draft revert PR for a merged PR |

With `mode: "update_in_place"`, `github.comment` uses a stable marker for the run and a positive integer `revision`. It creates the comment on first delivery and edits the bot's existing comment on subsequent revisions. Redelivering an older revision preserves the newer status.

PR results include `number`, `url` and `headSha`. Successful results set
`externalUrl` to the URL of the PR or comment. PR-number defaults use the
change's branch, then the GitHub PR work item. A queued result means GitHub
accepted the PR into the merge queue or enabled auto-merge. The coordinator
waits for the observed merge before starting post-merge checks.

On a branch without a merge queue, the effector enables GitHub auto-merge when
a direct merge is refused because a required check is pending. It checks the PR's
merge and review state and the reported required check results before enabling
it. Failed required checks remain a merge failure. Enable **Allow auto-merge**
under the repository's **Settings → General → Pull Requests** to use this
path, or approve after CI is green.

Before a new merge, enqueue, or auto-merge, the effector compares the PR's base branch and
base SHA with the approved change, marks drafts ready, and passes the approved
head SHA to GitHub. The coordinator checks the head again when it observes a
deferred merge. GitHub's merge endpoints cannot pin the base SHA atomically.
Strict required checks or merge queue checks can cover base movement after
that comparison.

Each delivery reconciles with GitHub before writing. Comment and revert recovery
checks the configured bot's marker. Revert recovery scans PRs created since
the source PR merged. Keep the marker in the GitHub body for
recovery. One factory instance serializes overlapping deliveries of a key.
The outbox should keep one active writer per key across processes because GitHub
does not offer an atomic marker lookup and create for comments and revert PRs.

The shared [workflow contract](../workflow/src/contract.ts) defines the request,
result, and approval binding.
