# @agentrail/github

GitHub integration for verify-only gate passes. Create one client per API origin and installation. Pass the same transport options to the App provider and client, including the Enterprise API prefix (typically `/api/v3`).

```ts
import {
  appTokenProvider, createGitHubClient, githubGateEvaluator,
  readPullRequest, startCheckRun, finishCheckRun,
} from "@agentrail/github";

const transport = { baseUrl, fetch };
const tokenProvider = appTokenProvider({ ...transport, appId, installationId, privateKeyPem });
const client = createGitHubClient({ ...transport, tokenProvider });
const snapshot = await readPullRequest(client, "acme/project", number);
if (!snapshot.ok) throw Error(snapshot.error.message);
const { change, reader } = snapshot.value;
const evaluator = githubGateEvaluator(client);
```

The App provider accepts a PKCS#1 or PKCS#8 RSA PEM. It signs an RS256 JWT with WebCrypto, backdates issuance by one minute and refreshes the installation token one minute before expiry. Pass `staticToken(token)` as the provider for read-only development. It rejects writes locally. Credential storage belongs to the caller.

| Feature | GitHub App repository permission |
| --- | --- |
| PR metadata, labels, changed files, `pull_request` subscription | Pull requests, read |
| Merge-base comparison and pinned file contents | Contents, read |
| Read external check runs and commit statuses | Checks, read and Commit statuses, read |
| Discover classic branch protection requirements | Administration, read |
| Create and update the evidence check | Checks, write |

Install the App on each repository it reads, including a private fork when reading fork contents. Verify the HMAC with `verifyWebhookSignature(rawBody, signatureHeader, webhookSecret)` before calling `parsePullRequestEvent(eventHeader, rawBody)`. The parser returns the action, repo slug, PR number, revisions, labels, author and optional installation ID.

## Transport

`request(relativePath, decode, options)` and `pages(relativePath, decodePage, options)` return `{ ok: true, value }` or `{ ok: false, error: { status, message } }`. Status zero denotes a local, decoding or transport failure. Paths are relative to the API prefix. Pagination follows same-origin Link headers within that prefix. Requests reject redirects, redact authentication credentials from server errors, and carry the User-Agent `agentrail-software-factory`.

Each request has a 90-second deadline covering the response body and retries. Two rate-limit retries are allowed by default. The client respects Retry-After and primary quota reset times. A secondary limit without a header begins with a one-minute delay. A wait exceeding the configured maximum returns the error immediately. Configure these with `timeoutMs`, `maxRetries`, and `maxRetryDelayMs`. Reads retry HTTP 5xx and network failures with bounded exponential backoff. Check completion retries from the acknowledged annotation offset. Ambiguous check creation failures return to the caller. [GitHub rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)

## Change identity and reader

The manifest hash is `sha256:` plus lowercase hex SHA-256 of UTF-8 `JSON.stringify(gitPointer(pr))`, without whitespace or a trailing newline. The exact keys and their order are shown here. Values come from the PR response.

```json
{"baseCommit":"<base.sha>","baseRef":"<base.ref>","branch":"<head.ref>","commit":"<head.sha>","pullRequest":{"number":7,"url":"<html_url>"},"repo":"<base.repo.full_name>"}
```

Persist this entire pointer in the artifact manifest to reproduce the hash. PR title, labels, author and patch text are outside the hash. File pagination must return the declared number of distinct paths and the PR revisions must match a second metadata read. GitHub exposes at most 3,000 PR files. A larger or incomplete result fails closed. Copied files map to additions. For the file-list binary flag, GitHub exposes a missing patch and zero line counts as an indirect signal. Empty files and mode-only changes can also have that shape, and pure renames have no textual patch. [GitHub pull requests](https://docs.github.com/en/rest/pulls/pulls)

The reader caches the SHA-pinned three-dot comparison and contents. It returns bytes for text and binary files up to 16 MiB. Files above the inline contents limit are streamed from the SHA-pinned raw representation and checked against the declared length. Missing entries and directories return null. Larger files raise an error naming the path. Other API errors propagate as sanitized exceptions through the shared ChangeReader interface.

## Gates and evidence

Register `githubGateEvaluator(client)` for both external-tier kinds. Required checks use explicit names or classic base-branch protection, including App IDs when supplied. The branch-protection list excludes the aggregate `Factory gates` check. Empty requirements fail closed. Missing checks remain pending until the timeout. The external gate waits for its configured `name` to appear. Both read check runs and the newest status per context for the exact head SHA. Every matching source must report success. Pending results use per-page ETags and increasing polling intervals up to one minute while observations stay the same. A transport failure yields a gate error.

Call `startCheckRun(client, slug, headSha, detailsUrl?)` once per pass and retain its numeric ID. Supply that ID and the pass's immutable EvidenceCard to `finishCheckRun(client, slug, id, card)`. Use one publisher per pass. On a partial update, call finish again with the same card. It reads the server's annotation count before appending remaining findings. The final batch sets the conclusion.

The summary identifies the run, artifacts and evidence bundle, followed by the gate table and separately labeled unverified claims. Summaries are capped at 65,535 UTF-8 bytes on a character boundary with a truncation note. Findings with a path and line become annotations in batches of 50. High severity maps to failure, medium to warning and low/info to notice. [GitHub check runs](https://docs.github.com/en/rest/checks/runs)

| First matching condition | Conclusion |
| --- | --- |
| A non-shadow gate references an artifact outside the card's approving set | `action_required` |
| Mandatory failure or gate error | `failure` |
| Mandatory inconclusive result or unfinished mandatory gate | `action_required` |
| Only shadow gates, no gates, or an advisory gate without a pass | `neutral` |
| Remaining completed pass, including recorded mandatory waivers | `success` |

## Local fake

```ts
import { createFakeGitHub } from "@agentrail/github/testing";
import { createGitHubClient, readPullRequest, staticToken } from "@agentrail/github";

const repo = {
  slug: "acme/project",
  pulls: [{
    number: 7, title: "Example", user: { login: "worker[bot]", type: "Bot" },
    base: { ref: "main", sha: "a".repeat(40) },
    head: { ref: "topic", sha: "b".repeat(40) },
    files: [], labels: ["verify"], diff: "",
  }],
};
const fake = await createFakeGitHub({ repos: [repo], pageSize: 1, basePath: "/api/v3" });
try {
  const client = createGitHubClient({ baseUrl: fake.baseUrl, tokenProvider: staticToken("test-token-read") });
  fake.inject({ path: "/repos/acme/project/pulls/7", status: 429, headers: { "retry-after": "0" } });
  const snapshot = await readPullRequest(client, repo.slug, 7);
} finally {
  await fake.close();
}
```

The server binds to `127.0.0.1:0`. Seed `FakeRepo` with PRs, contents by SHA/path, check runs, statuses (newest first) and branch protection. Set `cloneUrl` to a local fixture checkout for verifier tests. Mutate a seed or `fake.repos` between requests to complete a pending check or advance a head. Set `FakePR.changedFiles` above the seeded file count to simulate truncation. Inject failures by method and path (without the API prefix or query), with optional headers, message and repeat count. `fake.requests` records method, path, media type, User-Agent, authentication presence and request body. The fake generates test installation tokens and accepts fixture credentials. It implements the REST subset exercised here and does not enforce GitHub permissions.
