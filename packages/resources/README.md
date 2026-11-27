# @agentrail/resources

Resources per task (architecture plan §5.7, ADR-0003): a TaskProfile picks what an agent gets, and the control plane resolves it at run start, checked against its pins.

- **The profile catalog** (`loadProfiles`, `readProfileDirectory`): TaskProfiles from `.factory/profiles/`, validated against the v1beta1 schema. Each `match` is type-checked against the WorkItem schema when the catalog loads.
- **The classifier** (`catalog.classify(work, named?)`): the profile a stage or agent names, else the first in catalog order (file name order) whose CEL `match` is true. It reports every match, and every match that couldn't be evaluated. A failed match never selects its profile, so the run gets fewer resources, never more.
- **`ResourceResolver`** (`createResourceResolver`): the profile's pinned bundle (`resources.arr`) and extra text skills, from the mirror first and then one backend.
- **Backends:** the git catalog (`createGitCatalog`, the default) and ARR (`createArrBackend` over an `ArrClient`, optional).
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

- the backend's lock doesn't record the profile's pin;
- the bytes don't match the lock;
- a skill doesn't match its pin;
- a mirror copy doesn't match its key, or can't be read;
- ARR's export disagrees with the server's lock.

Nothing is fetched anew to replace a copy that failed, and no other version is tried. A damaged mirror copy must be removed by hand.

These are `resource_invalid`:

- a bundle naming an MCP server the profile doesn't grant;
- an unsafe path, or content over 200 files or 4 MiB.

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
