import { createHash } from "node:crypto";
import {
  type CacheAwareEvaluator,
  canonicalJson,
  digestOfSync,
  type GateContext,
  type GateOutcome,
} from "@agentrail/gates";
import type {
  AxeFinding,
  AxeScan,
  DesignEvidenceSource,
  DesignRevision,
  RenderSet,
  VisualEvidence,
} from "./evidence.ts";

export type {
  AxeFinding,
  AxeReport,
  AxeScan,
  DesignEvidenceSource,
  DesignRevision,
  RendererPin,
  RenderPair,
  RenderSet,
  TokenReport,
  VisualEvidence,
} from "./evidence.ts";

const visualKind = "builtin.design_visual_diff";
const axeKind = "builtin.design_axe";
const tokenKind = "builtin.design_token_lint";
const isDigest = (value: string) => /^sha256:[a-f0-9]{64}$/.test(value);
const fail = (summary: string): GateOutcome => ({ result: "fail", summary });

function validRevision(pin: DesignRevision, ctx: GateContext) {
  const { figma, storybook } = pin;
  return (
    figma.file.trim() &&
    figma.branch.trim() &&
    figma.revision.trim() &&
    Number.isSafeInteger(storybook.pr) &&
    storybook.pr > 0 &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(storybook.head_sha) &&
    storybook.repo === ctx.change.repo.slug &&
    storybook.head_sha === ctx.change.head.sha &&
    (ctx.change.pullRequest === undefined || storybook.pr === ctx.change.pullRequest.number) &&
    [
      pin.baseline_digest,
      pin.renderer_pin_hash,
      pin.axe_baseline_digest,
      pin.token_registry_digest,
    ].every(isDigest)
  );
}

function validRenderSet(set: RenderSet, rendererHash: string) {
  const { width, height } = set.renderer.viewport;
  return (
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    width > 0 &&
    height > 0 &&
    Number.isSafeInteger(width * height * 4) &&
    set.renderer.browser_version.trim() &&
    isDigest(set.renderer.fonts_digest) &&
    isDigest(set.renderer.fixtures_digest) &&
    digestOfSync(set.renderer) === rendererHash &&
    set.stories.length > 0 &&
    set.stories.every(({ story, digest }, index) => {
      const prior = set.stories[index - 1];
      return story.trim() && isDigest(digest) && (!prior || prior.story < story);
    })
  );
}

async function readPixels(
  source: DesignEvidenceSource,
  ctx: GateContext,
  digest: string,
  length: number,
) {
  ctx.signal.throwIfAborted();
  const received = await source.pixels(digest, ctx);
  if (received?.length !== length) return undefined;
  const pixels = Uint8Array.from(received);
  return `sha256:${createHash("sha256").update(pixels).digest("hex")}` === digest
    ? pixels
    : undefined;
}

function countChangedPixels(base: Uint8Array, head: Uint8Array): number {
  let changed = 0;
  for (let i = 0; i < base.length; i += 4) {
    if (
      base[i] !== head[i] ||
      base[i + 1] !== head[i + 1] ||
      base[i + 2] !== head[i + 2] ||
      base[i + 3] !== head[i + 3]
    )
      changed++;
  }
  return changed;
}

async function visualGate(
  source: DesignEvidenceSource,
  ctx: GateContext,
  pin: DesignRevision,
  hash: string,
): Promise<GateOutcome> {
  const spec = ctx.gate.spec;
  const max = "with" in spec ? spec.with?.max_changed_basis_points : undefined;
  if (typeof max !== "number" || !Number.isInteger(max) || max < 0 || max > 10_000)
    return fail("Invalid visual diff threshold");
  const report = await source.visual(ctx, pin);
  if (
    !report ||
    report.revision_hash !== hash ||
    !validRenderSet(report.baseline, pin.renderer_pin_hash) ||
    !validRenderSet(report.candidate, pin.renderer_pin_hash) ||
    digestOfSync(report.baseline) !== pin.baseline_digest
  )
    return fail("Visual evidence does not match the pinned renderer and baseline");

  const { baseline, candidate } = report;
  if (
    baseline.stories.length !== candidate.stories.length ||
    !baseline.stories.every(({ story }, i) => candidate.stories[i]?.story === story)
  )
    return fail("Visual evidence does not cover the baseline stories");
  const { width, height } = baseline.renderer.viewport;
  const pixelsPerStory = width * height;
  const diffs = [];
  let changed = 0;
  let exceeds = false;
  for (const [index, base] of baseline.stories.entries()) {
    const head = candidate.stories[index];
    if (!head) return fail("Visual evidence is missing a candidate screenshot");
    const basePixels = await readPixels(source, ctx, base.digest, pixelsPerStory * 4);
    if (!basePixels) return fail("Baseline screenshot bytes do not match their digest or viewport");
    const headPixels =
      head.digest === base.digest
        ? basePixels
        : await readPixels(source, ctx, head.digest, pixelsPerStory * 4);
    if (!headPixels)
      return fail("Candidate screenshot bytes do not match their digest or viewport");
    const count = headPixels === basePixels ? 0 : countChangedPixels(basePixels, headPixels);
    changed += count;
    if (BigInt(count) * 10_000n > BigInt(max) * BigInt(pixelsPerStory)) exceeds = true;
    diffs.push({ story: base.story, changed_pixels: count, total_pixels: pixelsPerStory });
  }

  const evidence: VisualEvidence = {
    ...report,
    diffs,
    max_changed_basis_points: max,
  };
  const approved =
    !exceeds || (await source.reviewedVisualDiff?.(digestOfSync(evidence), ctx)) === true;
  const link = await ctx.evidence.put({
    kind: "metrics",
    label: "Visual diff by story",
    mediaType: "application/json",
    content: canonicalJson(evidence),
  });
  const total = pixelsPerStory * diffs.length;
  return {
    result: approved ? "pass" : "fail",
    summary: exceeds
      ? approved
        ? "Designer reviewed this visual diff"
        : "Unreviewed visual diff exceeds the story threshold"
      : "Visual differences are within the story threshold",
    metrics: { changed_pixels: changed, total_pixels: total, changed_ratio: changed / total },
    evidence: [link],
  };
}

function findingKey({ story, rule, target }: AxeFinding): string {
  return canonicalJson([story, rule, target]);
}

function validScan(scan: AxeScan, rendererHash: string) {
  const stories = new Set(scan.stories);
  return (
    scan.renderer_pin_hash === rendererHash &&
    scan.axe_version.trim() &&
    stories.size > 0 &&
    stories.size === scan.stories.length &&
    scan.stories.every((story) => story.trim()) &&
    scan.findings.every(
      ({ story, rule, target }) =>
        stories.has(story) &&
        rule.trim() &&
        target.length > 0 &&
        target.every((part) => part.trim()),
    )
  );
}

async function axeGate(
  source: DesignEvidenceSource,
  ctx: GateContext,
  pin: DesignRevision,
  hash: string,
): Promise<GateOutcome> {
  const report = await source.axe(ctx, pin);
  if (!report || report.revision_hash !== hash) return fail("Missing or mismatched axe report");
  const { baseline, candidate } = report;
  if (
    !validScan(baseline, pin.renderer_pin_hash) ||
    !validScan(candidate, pin.renderer_pin_hash) ||
    digestOfSync(baseline) !== pin.axe_baseline_digest ||
    baseline.axe_version !== candidate.axe_version ||
    canonicalJson([...baseline.stories].sort()) !== canonicalJson([...candidate.stories].sort())
  )
    return fail(
      "Axe scans do not match the pinned baseline, renderer, axe version or story coverage",
    );

  const prior = new Set(baseline.findings.map(findingKey));
  const current = new Map(candidate.findings.map((finding) => [findingKey(finding), finding]));
  const introduced = [...current].filter(([key]) => !prior.has(key)).map(([, finding]) => finding);
  const metrics = {
    baseline_findings: prior.size,
    existing_findings: current.size - introduced.length,
    new_findings: introduced.length,
  };
  const link = await ctx.evidence.put({
    kind: "findings",
    label: "Axe regressions",
    mediaType: "application/json",
    content: canonicalJson({
      revision_hash: hash,
      report_digest: digestOfSync(report),
      ...metrics,
      introduced,
    }),
  });
  return {
    result: introduced.length ? "fail" : "pass",
    summary: `${introduced.length} new axe findings, ${metrics.existing_findings} still present from baseline`,
    metrics,
    evidence: [link],
  };
}

async function tokenGate(
  source: DesignEvidenceSource,
  ctx: GateContext,
  pin: DesignRevision,
  hash: string,
): Promise<GateOutcome> {
  const report = await source.tokens(ctx, pin);
  if (
    !report ||
    report.revision_hash !== hash ||
    digestOfSync(report.registry) !== pin.token_registry_digest
  )
    return fail("Token report does not match the pinned registry or revision");
  let violations = 0;
  for (const { category, value } of report.styles) {
    const token = /^var\((--[a-zA-Z0-9_-]+)\)$/.exec(value.trim())?.[1];
    if (
      (category !== "color" && category !== "spacing" && category !== "typography") ||
      !token ||
      !Object.hasOwn(report.registry, token) ||
      report.registry[token] !== category
    )
      violations++;
  }
  const metrics = { checked_styles: report.styles.length, violations };
  const link = await ctx.evidence.put({
    kind: "metrics",
    label: "Design token lint",
    mediaType: "application/json",
    content: canonicalJson({
      revision_hash: hash,
      report_digest: digestOfSync(report),
      registry_digest: pin.token_registry_digest,
      ...metrics,
    }),
  });
  return {
    result: violations ? "fail" : "pass",
    summary: violations
      ? `${violations} raw or unregistered design token values`
      : "Design tokens match the pinned registry",
    metrics,
    evidence: [link],
  };
}

export function createDesignGateEvaluator(source: DesignEvidenceSource): CacheAwareEvaluator {
  return {
    kinds: [visualKind, axeKind, tokenKind],
    tier: "external",
    cache: "never",
    async evaluate(ctx) {
      try {
        const revision = await source.revision(ctx);
        if (!revision || !isDigest(revision.hash) || !validRevision(revision.pin, ctx))
          return fail("Missing revision pin or mismatched Storybook change");
        const { pin, hash } = revision;
        switch (ctx.gate.spec.kind) {
          case visualKind:
            return await visualGate(source, ctx, pin, hash);
          case axeKind:
            return await axeGate(source, ctx, pin, hash);
          case tokenKind:
            return await tokenGate(source, ctx, pin, hash);
          default:
            return fail("Unsupported design gate");
        }
      } catch {
        return fail("Design evidence could not be verified");
      }
    },
  };
}
