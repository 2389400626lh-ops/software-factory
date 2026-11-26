# MCP gateway

`generateGatewayConfig(deployment)` selects the profile's granted MCP targets and
binds each target to its broker resource. Supply the same server names and
resource URIs when minting the run token. The gateway reads per-tool permissions
from the signed `allowed` claim on each request. Skip gateway startup for
profiles without MCP grants.

`lintGatewayConfig(yaml, deployment)` checks the full document against the
trusted deployment. It rejects extra fields, duplicate YAML keys and aliases.
`lintGatewayRuntime` checks the image pin and launch environment, including
`SESSION_KEY`. The broker token endpoint uses the HTTP exchange configuration
from ADR-0006. MCP endpoint URLs require HTTPS outside loopback.

`superviseGateway(options, runner, signal)` generates and lints the config
before launching the pinned agentgateway image. The injected Docker runner
stages the config and key mount, passes the private launch environment, and
waits on and removes containers by ID. The runner should make the key readable
by the container user and keep launch data out of diagnostics. The supervisor
removes an exited container before allowing up to three restarts, keeps the
session key across those restarts and removes the current container when
cancelled. Supply a fixed loopback port for all launches. A minute of uninterrupted
uptime resets the restart budget.

## Verification

From the repository root, with Node 24 and Bun 1.4.5:

```sh
source ~/.nvm/nvm.sh && nvm use
bun x vitest run packages/mcp-gateway
bun test packages/mcp-gateway
MCP_GATEWAY_SUITE=1 bun packages/mcp-gateway/test/docker-suite.ts
```

The opt-in Docker suite requires the gateway and Bun fixture digests from
`spikes/gateway/docker-compose.yaml` in the local image cache. It stages the
generated config with the spike's synthetic services, runs the functional
checks on Node and Bun, scans logs, and tears down the stack. The negative
control runs only after the default stack passes, with its own container,
client identity and audience. Independent golden and mutation tests cover
the controls checked by the spike's fixed-format YAML assertions.
