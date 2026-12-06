import { createHash } from "node:crypto";
import { digestOfSync as digestOf, type GateContext, resolveGate } from "@agentrail/gates";
import { expect, it } from "vitest";
import {
  createDesignGateEvaluator,
  type DesignEvidenceSource,
  type DesignRevision,
  type RendererPin,
} from "./index.ts";

const hashBytes = (bytes: string | Uint8Array): `sha256:${string}` =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

const renderer: RendererPin = {
  viewport: { width: 2, height: 2 },
  fonts_digest: digestOf("fonts"),
  browser_version: "chromium-123.0.0.0",
  fixtures_digest: digestOf("fixtures"),
};
const rendererHash = digestOf(renderer);
const story = "button--primary";
const basePixels = new Uint8Array(16);
const baseline = { renderer, stories: [{ story, digest: hashBytes(basePixels) }] };
const existing = { story, rule: "color-contrast", target: ["#legacy"] };
const axeBaseline = {
  renderer_pin_hash: rendererHash,
  axe_version: "4.10.0",
  stories: [story],
  findings: [existing],
};
const registry = {
  "--color-primary": "color",
  "--space-small": "spacing",
  "--font-body": "typography",
} as const;
const revision: DesignRevision = {
  figma: { file: "file-test", branch: "branch-test", revision: "figma-1" },
  storybook: { repo: "test/design", pr: 17, head_sha: "a".repeat(40) },
  baseline_digest: digestOf(baseline),
  renderer_pin_hash: rendererHash,
  axe_baseline_digest: digestOf(axeBaseline),
  token_registry_digest: digestOf(registry),
};
const revisionHash = digestOf(revision);
const changeHash = digestOf("storybook change");
const signal = new AbortController().signal;

function evidence({
  pixels = basePixels,
  observedRenderer = renderer,
  findings = [existing],
  styles = [
    { category: "color", value: "var(--color-primary)" },
    { category: "spacing", value: "var(--space-small)" },
    { category: "typography", value: "var(--font-body)" },
  ],
}: {
  pixels?: Uint8Array;
  observedRenderer?: RendererPin;
  findings?: typeof axeBaseline.findings;
  styles?: NonNullable<Awaited<ReturnType<DesignEvidenceSource["tokens"]>>>["styles"];
} = {}): DesignEvidenceSource {
  const screenshots = new Map<string, Uint8Array>([
    [hashBytes(basePixels), basePixels],
    [hashBytes(pixels), pixels],
  ]);
  return {
    revision: async () => ({ pin: revision, hash: revisionHash }),
    visual: async () => ({
      revision_hash: revisionHash,
      baseline,
      candidate: { renderer: observedRenderer, stories: [{ story, digest: hashBytes(pixels) }] },
    }),
    pixels: async (digest) => screenshots.get(digest),
    axe: async () => ({
      revision_hash: revisionHash,
      baseline: axeBaseline,
      candidate: { ...axeBaseline, findings },
    }),
    tokens: async () => ({ revision_hash: revisionHash, registry, styles }),
  };
}

const checks = [
  "builtin.design_visual_diff",
  "builtin.design_axe",
  "builtin.design_token_lint",
] as const;
async function evaluate(kind: (typeof checks)[number], source: DesignEvidenceSource, max = 0) {
  const gate = await resolveGate("design", {
    kind,
    enforcement: "hard_mandatory",
    ...(kind === checks[0] && { with: { max_changed_basis_points: max } }),
  });
  if (!gate.ok) throw Error(gate.error.message);
  const ctx: GateContext = {
    gate: gate.gate,
    change: {
      artifactHash: changeHash,
      repo: { slug: revision.storybook.repo, url: "https://example.test/design" },
      head: { ref: "storybook", sha: revision.storybook.head_sha },
      base: { ref: "main", sha: "b".repeat(40) },
      author: { login: "test-agent", kind: "bot" },
      files: [],
      labels: [],
    },
    reader: { patch: async () => "", readFile: async () => null },
    evidence: {
      put: async ({ kind, content }) => ({ kind, hash: hashBytes(content) }),
    },
    signal,
  };
  return createDesignGateEvaluator(source).evaluate(ctx);
}

it("passes the three gates for a pinned candidate with clean axe and registered tokens", async () => {
  const source = evidence({ findings: [] });
  for (const kind of checks) expect(await evaluate(kind, source)).toMatchObject({ result: "pass" });
});

it("counts changed RGBA pixels once and applies the exact threshold", async () => {
  const pixels = Uint8Array.from(basePixels);
  pixels.set([1, 2, 3], 0);
  const src = evidence({ pixels });
  const unreviewed = await evaluate(checks[0], src, 2499);
  expect(unreviewed).toMatchObject({
    result: "fail",
    metrics: { changed_pixels: 1, total_pixels: 4, changed_ratio: 0.25 },
  });
  expect(await evaluate(checks[0], src, 2500)).toMatchObject({ result: "pass" });
  const reviewedVisualDiff = async (digest: string) => digest === unreviewed.evidence?.[0]?.hash;
  expect(await evaluate(checks[0], { ...src, reviewedVisualDiff }, 2499)).toMatchObject({
    result: "pass",
    metrics: { changed_pixels: 1 },
  });
  pixels[4] = 1;
  expect(
    await evaluate(checks[0], { ...evidence({ pixels }), reviewedVisualDiff }, 2499),
  ).toMatchObject({ result: "fail", metrics: { changed_pixels: 2 } });
});

for (const [field, value] of [
  ["viewport", { width: 1, height: 4 }],
  ["fonts_digest", digestOf("different fonts")],
  ["browser_version", "chromium-124.0.0.0"],
  ["fixtures_digest", digestOf("different fixtures")],
] as const) {
  it(`refuses renderer drift in ${field}`, async () => {
    const observedRenderer = { ...renderer, [field]: value };
    expect(await evaluate(checks[0], evidence({ observedRenderer }), 10000)).toMatchObject({
      result: "fail",
    });
  });
}

it("rejects substituted baseline pixels even when the manifest claims the old digest", async () => {
  const src = evidence();
  expect(
    await evaluate(checks[0], {
      ...src,
      pixels: async () => new Uint8Array(16).fill(7),
    }),
  ).toMatchObject({ result: "fail" });
});

it("reports existing axe findings and fails a new node with the same rule", async () => {
  expect(await evaluate(checks[1], evidence())).toMatchObject({
    result: "pass",
    metrics: { baseline_findings: 1, existing_findings: 1, new_findings: 0 },
  });
  const findings = [existing, { ...existing, target: ["#regression"] }];
  expect(await evaluate(checks[1], evidence({ findings }))).toMatchObject({
    result: "fail",
    metrics: { baseline_findings: 1, existing_findings: 1, new_findings: 1 },
  });
});

it("rejects raw, unregistered and wrong-category style values", async () => {
  expect(
    await evaluate(
      checks[2],
      evidence({
        styles: [
          { category: "color", value: "#fff" },
          { category: "spacing", value: "12px" },
          { category: "typography", value: "sans-serif" },
          { category: "color", value: "var(--missing)" },
          { category: "color", value: "var(--font-body)" },
          { category: "color", value: "var(--color-primary, red)" },
        ],
      }),
    ),
  ).toMatchObject({ result: "fail", metrics: { violations: 6 } });
});
