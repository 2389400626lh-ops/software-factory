# get.agentrail.co and schemas.agentrail.co

[vercel.json](vercel.json) configures the Vercel project behind both hostnames. The project holds no files of its own. Each request is passed through to the matching file on this repository's `main` branch at `raw.githubusercontent.com`.

| URL | File in this repository |
| --- | --- |
| `https://get.agentrail.co/` | [install/install.sh](../../install/install.sh) |
| `https://get.agentrail.co/install.ps1` | [install/install.ps1](../../install/install.ps1) |
| `https://schemas.agentrail.co/factory/v1beta1/<file>` | [schemas/v1beta1/](../../schemas/v1beta1/)`<file>` |
| `https://schemas.agentrail.co/packs/perf/v1/<file>` | [packs/perf/skills/perf/schemas/](../../packs/perf/skills/perf/schemas/)`<file>` |
| `https://schemas.agentrail.co/packs/design/<file>` | [packs/design/skills/design/schemas/](../../packs/design/skills/design/schemas/)`<file>` |

Any other path returns 404. A change to an installer or a schema goes live a few minutes after it merges to `main`, once GitHub's cache expires, with no redeploy. Because `curl -fsSL https://get.agentrail.co | sh` runs whatever `install/install.sh` holds on `main`, review changes to `install/` as carefully as a release.

## Deploy

The project is `agentrail-get` in the Vercel team `agentrail`. Redeploy only when `vercel.json` changes:

```sh
cd deploy/agentrail-get
vercel link --yes --project agentrail-get --scope agentrail   # first time only
vercel deploy --prod --scope agentrail
```

`vercel link` writes `.vercel/` and `.env.local`. Git ignores both; don't commit them.

Both hostnames are CNAME records in the `agentrail.co` zone on AWS Route 53. They point at the target that `vercel domains verify get.agentrail.co --scope agentrail` prints for this project.
