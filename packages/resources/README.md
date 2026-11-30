# @agentrail/resources

Resources per task (architecture plan §5.7, ADR-0003): a TaskProfile picks what an agent gets, and the control plane resolves it at run start, checked against its pins.

- **The profile catalog** (`loadProfiles`, `readProfileDirectory`): TaskProfiles from `.factory/profiles/`, validated against the v1beta1 schema. Each `match` is type-checked against the WorkItem schema when the catalog loads.
- **The classifier** (`catalog.classify(work, { named?, eligible })`): the profile a stage or agent names, else the first in catalog order (file name order) whose CEL `match` is true. `eligible` is the caller's authoritative set of profiles this work item may get; a profile outside it is never selected, by name (`policy_denied`) or by match. A match that can't be evaluated (an error, the CEL cost limit, not a bool) before any true match fails classification (`resource_invalid`): it might have won, and file-name order says nothing about which profile is narrower. One after the winner is reported in `failed`. The work item is CEL input only.
- **`ResourceResolver`** (`createResourceResolver`): the profile's pinned bundle (`resources.arr`) and extra text skills, from the mirror first and then one backend. `mcpGateway` gives the deployment's gateway URL for each MCP server.
- **Backends:** the git catalog (`createGitCatalog`, the default) and ARR (`createArrBackend` over an `ArrClient` and ARR's own digest algorithm, optional).
- **The mirror** (`createFsMirror`, `createMemoryMirror`): verified copies keyed by (kind, id, version, digest), for offline runs and replays.

## The git catalog

Resources live under `.factory/resources/`, read from one reviewed commit with git plumbing. Nothing is checked out, and symlinks and submodules are refused.

```
.factory/resources/
  resources.lock.json
  bundles/<namespace>/<name>/<version>/bundle.yaml   (and its prompts)
  skills/<namespace>/<name>/<version>/SKILL.md       (and the skill's other files)
```

```yaml
# bundles/acme/web-bugfix/1.4.2/bundle.yaml
agent: acme/web-bugfix
version: 1.4.2
skills: [acme/tdd@1.0.0, acme/changelog@1.0.0]   # in order; each in the lock
prompts: [prompts/system.md]
mcp:                                              # credential-free gateway URLs only
  - { server: github, url: "https://gateway.example/mcp/github" }
```

The lock maps `<id>@<version>` to a digest for every approved bundle and skill. `lockCatalogDirectory` computes it from the files on disk, and `formatLock` writes it.

## Digests

The digest is the factory's own, whichever backend served the bytes (`digest.ts`):

- **A skill:** the SHA-256 of its file manifest (path, content hash, executable bit) with its id and version.
- **A bundle:** the SHA-256 of its own files' manifest with its skills' pins, in order.

So a profile's one pin covers every byte. ARR's own lock digest is checked for consistency and kept as provenance only.

## Failing closed

Each of these is `lock_mismatch`, never retried:

- the git catalog has no lock file, or a damaged one;
- the catalog carries a resource its lock doesn't pin, or pins one it doesn't carry (a resource it neither pins nor carries is `resource_not_found`);
- the backend's lock doesn't record the profile's pin;
- the bytes don't match the lock;
- a skill doesn't match its pin;
- a mirror copy doesn't match its key, or can't be read;
- ARR's export disagrees with the server's lock;
- a searched skill has no digest recorded apart from its bytes, or its bytes don't match it (the git lock's factory digest, or ARR's digest recomputed with ARR's algorithm).

Nothing is fetched anew to replace a copy that failed, and no other version is tried. A damaged mirror copy must be removed by hand.

A mirror hit is checked against the pin it is stored under and doesn't consult the backend, so offline runs and replays resolve. A successful resolution from the mirror says the bytes are the ones pinned, not that today's catalog lock still records them. A bundle entry is written only after every skill it names is in the mirror, so a failed skill write leaves no bundle entry and the next run fetches again.

These are `resource_invalid`:

- a bundle naming an MCP server the profile doesn't grant, one the deployment has no gateway for, or one at another URL than the deployment's gateway (a bundle never sets where an MCP server is);
- an unsafe path, or content over 200 files or 4 MiB;
- a bundle with all its skills over 1,000 files or 16 MiB, or naming more than 50 skills or 32 MCP servers.

## Bounded work

Reads are bounded before they happen. The git reader sizes every blob from the tree listing, refuses a directory over its limits without reading it, and charges each blob to a shared read budget as it loads: a bundle and all its skills share one. A skill search's query is at most 1 KiB (longer ones reach no backend) and is scored on at most 32 words. A catalog search reads at most 1,000 approved skills' `SKILL.md`, and 16 MiB of them in all; a catalog with more approved skills in the searched namespaces is refused. The resolver asks one search for at most 100 candidates.

## Text-skill search

`searchSkills(profile, query, { taken, extras })` stays within the profile's `extra_skills`:

- search must be on, and only the policy's namespaces are searched;
- at most `max` extras in all;
- only approved skills (those in the lock), at their newest approved version;
- only text skills: UTF-8 files, none executable, with a `SKILL.md` front matter that has a name and a description;
- never MCP servers.

A skill that isn't text-only, or whose name the run already renders, is reported in `skipped`.

## Not built here

- An HTTP `ArrClient`. ADR-0003 makes ARR optional, on conditions: strict replay of older component versions, and a least-privilege machine identity.
- The executor's use of resolved skills: `fromResolved` and `combineSkills` in `packages/agent-stage/src/skills.ts` are ready for it.
- Profile selection in the engine (P2-40), and a `factory` command that writes the lock.

### Private hosted ARR

`createHostedArrClient` requires a deployment-configured broker URL and an
allowlist keyed by tenant, team, catalog, operation, and release. Without a
broker URL, hosted ARR is disabled. The broker must authorize the scope in the
request path and headers against its own access grants. The allowlist may
provide a scoped broker authorization header and must provide a trusted
`sha256:<hex>` digest of each immutable lock, export, and skill response.
Search candidates carry ARR digests and require a separately pinned skill
fetch before use.

The broker serves JSON under
`/v1/tenants/{tenant}/teams/{team}/catalogs/{catalog}/` with these suffixes.

- `agents/{namespace}/{name}/versions/{version}/lock` returns the ARR lock.
- `agents/{namespace}/{name}/versions/{version}/export` returns the lock,
  bundle files and exported skills.
- `skills/{namespace}/{name}/versions/{version}` returns the files and
  `arrDigest` for one skill.
- `search` takes `q`, `limit`, and repeated `namespace` parameters.

File `content` is standard base64. Compose the client with
`createArrBackend` to verify component and factory digests and resolve
against the profile pin. Private ARR resolution uses fresh broker access
and bypasses the generic resource mirror.
