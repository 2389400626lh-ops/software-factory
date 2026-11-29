import { readFileSync } from "node:fs";
import { rootCertificates } from "node:tls";
import { expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { generateGatewayConfig, lintGatewayConfig } from "../src/index.ts";
import { spikeDeployment } from "./fixtures.ts";

const golden = readFileSync(
  new URL("../../../spikes/gateway/gateway/config.yaml", import.meta.url),
  "utf8",
).replaceAll(/host: http:\/\/upstream-(?:wiki|tracker):/g, "host: http://127.0.0.1:");

it("reproduces the spike config with MCP transports on loopback", () => {
  const result = generateGatewayConfig(spikeDeployment);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(parse(result.value)).toEqual(parse(golden));
  expect(lintGatewayConfig(result.value, spikeDeployment)).toEqual({ ok: true, value: undefined });
});

it("emits only granted targets and binds the exchange to the registered resource", () => {
  const result = generateGatewayConfig({
    ...spikeDeployment,
    grants: [{ server: "tracker", tools: ["read_issue"] }],
    upstreams: [
      ...spikeDeployment.upstreams.slice(1),
      {
        server: "tracker",
        resource: "https://tracker.example.test/oauth-resource",
        endpoint: "https://tracker.example.test/mcp",
      },
    ],
  });
  if (!result.ok) throw new Error(result.error.code);
  const targets = parse(result.value).binds[0].listeners[0].routes[0].backends[0].mcp.targets;
  expect(targets).toHaveLength(1);
  expect(targets[0]).toMatchObject({
    name: "tracker",
    mcp: { host: "https://tracker.example.test/mcp" },
    policies: {
      backendAuth: {
        oauthTokenExchange: { resources: ["https://tracker.example.test/oauth-resource"] },
      },
    },
  });
});

for (const [name, grants] of [
  ["no grants", []],
  ["unknown target", [{ server: "unknown", tools: ["read"] }]],
  ["ambiguous target", [{ server: "has_underscore", tools: ["read"] }]],
  ["duplicate target", [...spikeDeployment.grants, ...spikeDeployment.grants]],
  ["wildcard tool", [{ server: "tracker", tools: ["*"] }]],
] as const) {
  it(`rejects ${name}`, () => {
    expect(generateGatewayConfig({ ...spikeDeployment, grants })).toMatchObject({ ok: false });
  });
}

const route = "binds.0.listeners.0.routes.0";
const mcp = `${route}.backends.0.mcp`;
const exchange = `${mcp}.targets.0.policies.backendAuth.oauthTokenExchange`;

const mutations: readonly [name: string, path: string, value?: unknown][] = [
  ["extra bind", "binds.1", { port: 59002, listeners: [] }],
  ["extra listener", "binds.0.listeners.1", { name: "other" }],
  ["extra route", "binds.0.listeners.0.routes.1", { name: "other" }],
  ["non-exact MCP path", `${route}.matches.0.path`, { prefix: "/" }],
  ["missing allow rule", `${route}.policies.mcpAuthorization.rules`, []],
  ["weakened allow rule", `${route}.policies.mcpAuthorization.rules.0.allow`, "true"],
  ["missing JWT policy", `${route}.policies.jwtAuth`],
  ["non-strict JWT mode", `${route}.policies.jwtAuth.mode`, "optional"],
  ["second audience", `${route}.policies.jwtAuth.audiences.1`, "https://other.example.test"],
  ["different JWKS", `${route}.policies.jwtAuth.jwks.url`, "https://other.example.test/jwks"],
  ["token cache", `${exchange}.cache.maxEntries`],
  ["passthrough", `${mcp}.targets.0.policies.backendAuth.passthrough`, {}],
  ["missing token exchange", exchange],
  ["wrong resource", `${exchange}.resources.0`, "https://other.example.test/mcp"],
  ["missing gateway client authentication", `${exchange}.clientAuth`],
  ["fail-open behavior", `${mcp}.failureMode`, "failOpen"],
  ["missing tool prefix policy", `${mcp}.prefixMode`],
  ["missing condition", `${mcp}.targets.1.condition`],
  ["wrong target condition", `${mcp}.targets.1.condition`, '"tracker" in jwt.allowed'],
  ["admin listener", "config.adminAddr"],
  ["stats listener", "config.statsAddr"],
  ["default access-log path", "config.logging.fields"],
  ["logging a query field", "config.logging.fields.add.query", "request.query"],
];

for (const [name, path, value] of mutations) {
  it(`flags ${name}`, () => {
    const doc = parse(golden);
    const keys = path.split(".");
    const key = keys.pop() as string;
    const parent = keys.reduce((node, part) => node[part], doc);
    if (value === undefined) {
      Reflect.deleteProperty(parent, key);
    } else {
      parent[key] = value;
    }
    expect(lintGatewayConfig(stringify(doc), spikeDeployment)).toMatchObject({
      ok: false,
      error: { code: "unsafe_config" },
    });
  });
}

it("rejects ambiguous YAML instead of linting a silently overwritten mapping", () => {
  expect(lintGatewayConfig(`${golden}\nconfig: {}\n`, spikeDeployment)).toMatchObject({
    ok: false,
    error: { code: "invalid_yaml" },
  });
});

it("requires HTTPS for a remote MCP endpoint", () => {
  for (const [endpoint, ok] of [
    ["http://upstream.example/mcp", false],
    ["http://127.0.0.1.example/mcp", false],
    ["http://[::1]/mcp", true],
  ] as const) {
    expect(
      generateGatewayConfig({
        ...spikeDeployment,
        upstreams: spikeDeployment.upstreams.map((u) => ({ ...u, endpoint })),
      }).ok,
    ).toBe(ok);
  }
});

it("pins a validated CA with certificate and hostname verification", () => {
  const caBundlePem = rootCertificates[0];
  if (!caBundlePem) throw Error("Missing CA fixture");
  const deployment = {
    ...spikeDeployment,
    upstreams: spikeDeployment.upstreams.map((upstream) =>
      upstream.server === "tracker"
        ? {
            ...upstream,
            endpoint: "https://tracker.example.test/mcp",
            caBundlePem,
          }
        : upstream,
    ),
  };
  const generated = generateGatewayConfig(deployment);
  if (!generated.ok) throw Error(generated.error.code);
  const { targets } = parse(generated.value).binds[0].listeners[0].routes[0].backends[0].mcp;
  expect(
    targets.find((target: { name: string }) => target.name === "tracker").policies.backendTLS,
  ).toEqual({ root: "/run/sf/mcp-ca-tracker.pem" });
  expect(lintGatewayConfig(generated.value, deployment).ok).toBe(true);
});

it("rejects empty, malformed and path-like CA bundle inputs", () => {
  for (const caBundlePem of [
    "",
    "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----",
    "../ca.pem",
  ]) {
    const result = generateGatewayConfig({
      ...spikeDeployment,
      upstreams: spikeDeployment.upstreams.map((upstream) => ({
        ...upstream,
        endpoint: "https://tracker.example.test/mcp",
        caBundlePem,
      })),
    });
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_deployment" } });
  }
});
