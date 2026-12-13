# Running the runner in containers and sandboxes

The runner image is `ghcr.io/agentrail-co/factory-runner` (`linux/amd64`, `linux/arm64`),
built from [`Dockerfile.runner`](../../../Dockerfile.runner). It starts `factory runner run`
as the non-root `runner` user (uid 10001) and sets `FACTORY_PREISOLATED=1`: the container or
sandbox is itself the isolation boundary, so the runner does not start nested Docker.

Configuration is environment-only:

| Variable | Purpose |
| -------- | ------- |
| `FACTORY_URL` | Base URL of your factory server (required). |
| `FACTORY_RUNNER_TOKEN` | Runner token for ephemeral, stateless sandboxes. |
| `FACTORY_ENROLL_TOKEN` | On first start with `FACTORY_PREISOLATED=1` and `FACTORY_URL`, the runner exchanges this token and saves its credential. Restarting the same container reuses that credential. A replacement container needs a new token or a persistent, private config directory. |
| `FACTORY_WORKSPACE_DIR` | Workspace cache (default `/var/lib/agentrail/workspaces`). |
| `FACTORY_PREISOLATED` | `1` selects `--isolation preisolated`. |
| `FACTORY_AGENT` | `auto` (default), `claude` or `codex`; same as `--agent`. |
| `FACTORY_CHECKS` | `auto` (default), `docker`, `host` or `skip`; same as `--checks`. |
| `FACTORY_ALLOW_BASELINE_FAILURES` | `1` accepts a failing check when the unmodified base commit fails it too (`--allow-baseline-failures`). Such gates remain inconclusive and block approval until they pass. Off by default. |

Use `--isolation preisolated` only inside a disposable sandbox. This is the only mode
that permits `--checks host`. Docker mode requires Docker for repository scripts on every OS.
Skipped or missing scripts cannot satisfy mandatory gates. `--dry-run` checks connectivity
without claiming a job. A normal run needs a checkout in the workspace cache or an explicit
`--repo-dir`. Missing checkouts fail preparation.

Upgrade the runner and coordinator together. Reports must include the current lease ID,
base commit, verified Git tree, and a result and evidence for every gate. An identical
retry on the same lease is safe. A conflicting report is rejected.

The hosted coordinator currently accepts `dev.issue-to-pr` only. Use the local PR verifier
for `verify.pull-request`. In BYO mode, configure a hosted executor with independent
`verify` and `apply` implementations before submitting work. The verifier must reconstruct
the reported diff on the pinned base and check its tree against `task.target.treeSha`.
The apply adapter must reject base drift or a different resulting tree. The built-in
simulator produces synthetic receipts and does not write to a forge.

Never bake tokens into an image or commit them. Pass them as environment variables or secrets.

The default image has no agent CLIs. The `with-agents` target adds Node 24 LTS so you can
install `@anthropic-ai/claude-code` or `@openai/codex` on top:

```sh
docker build -f Dockerfile.runner --target with-agents -t my-factory-runner .
```

## Docker / Docker Compose

```sh
docker run -d --name sf-runner --restart unless-stopped \
  --read-only --tmpfs /tmp --tmpfs /home/runner:uid=10001,gid=10001 \
  --cap-drop ALL --security-opt no-new-privileges:true \
  -e FACTORY_URL -e FACTORY_RUNNER_TOKEN \
  -v sf-runner-workspaces:/var/lib/agentrail/workspaces \
  ghcr.io/agentrail-co/factory-runner:latest
```

Or use [`../docker-compose.yml`](../docker-compose.yml): put `FACTORY_URL` and
`FACTORY_RUNNER_TOKEN` in a `.env` file beside it, then `docker compose up -d`.

## Kubernetes

[`../kubernetes/deployment.yaml`](../kubernetes/deployment.yaml) is a hardened Deployment
(non-root, no privilege escalation, all capabilities dropped, read-only root filesystem,
60 s termination grace). Create the Secret out of band rather than editing the placeholder:

```sh
kubectl create secret generic factory-runner \
  --from-literal=FACTORY_URL=https://factory.example.com \
  --from-literal=FACTORY_RUNNER_TOKEN="$FACTORY_RUNNER_TOKEN"
```

Then apply only the Deployment (delete the example Secret document from the file first).

## E2B sandboxes

Inside an E2B sandbox (a Firecracker microVM) nested Docker is unavailable, so use
`preisolated`. Install the `factory` binary from a release or run the image's contents, then:

```sh
FACTORY_PREISOLATED=1 FACTORY_URL=... FACTORY_RUNNER_TOKEN=... factory runner run
```

Pass the token through the sandbox's `envs` option, not the template.

## Vercel Sandbox

Vercel Sandbox is also a microVM without a Docker daemon. Set the same variables through the
sandbox's `env` option:

```sh
FACTORY_PREISOLATED=1 FACTORY_URL=... FACTORY_RUNNER_TOKEN=... factory runner run
```

## GitHub Actions ephemeral runner job

Run one job and exit. The Actions VM is discarded afterwards, so `preisolated` is appropriate:

```yaml
jobs:
  factory-runner:
    runs-on: ubuntu-latest
    steps:
      - name: Run one factory job
        env:
          FACTORY_URL: ${{ secrets.FACTORY_URL }}
          FACTORY_RUNNER_TOKEN: ${{ secrets.FACTORY_RUNNER_TOKEN }}
        run: |
          docker run --rm -e FACTORY_URL -e FACTORY_RUNNER_TOKEN \
            ghcr.io/agentrail-co/factory-runner:latest --once --isolation preisolated
```
