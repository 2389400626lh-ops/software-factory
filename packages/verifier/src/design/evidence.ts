import type { GateContext } from "@agentrail/gates";

export interface DesignRevision {
  figma: { file: string; branch: string; revision: string };
  storybook: { repo: string; pr: number; head_sha: string };
  baseline_digest: string;
  renderer_pin_hash: string;
  axe_baseline_digest: string;
  token_registry_digest: string;
}

export interface RendererPin {
  viewport: { width: number; height: number };
  fonts_digest: string;
  browser_version: string;
  fixtures_digest: string;
}

export interface RenderSet {
  renderer: RendererPin;
  /** Sorted by story ID, with one digest of row-major, 1x RGBA8 pixels per story. */
  stories: readonly { story: string; digest: string }[];
}

export interface RenderPair {
  revision_hash: string;
  baseline: RenderSet;
  candidate: RenderSet;
}

export interface VisualEvidence extends RenderPair {
  diffs: readonly { story: string; changed_pixels: number; total_pixels: number }[];
  max_changed_basis_points: number;
}

export interface AxeFinding {
  story: string;
  rule: string;
  /** Ordered axe selector path, including any frame or shadow-root selectors. */
  target: readonly string[];
}

export interface AxeScan {
  renderer_pin_hash: string;
  axe_version: string;
  stories: readonly string[];
  findings: readonly AxeFinding[];
}

export interface AxeReport {
  revision_hash: string;
  baseline: AxeScan;
  candidate: AxeScan;
}

type TokenCategory = "color" | "spacing" | "typography";

export interface TokenReport {
  revision_hash: string;
  registry: Readonly<Record<string, TokenCategory>>;
  styles: readonly { category: TokenCategory; value: string }[];
}

/** The coordinator scopes this adapter to the run and pass. Evidence comes from trusted
 * render, axe and style extraction workers against the pinned revisions. A candidate cannot
 * supply its own gate inputs, choose its comparison corpus or override the team baseline,
 * renderer, axe baseline or token registry. Validate shape and grants at each artifact read. */
export interface DesignEvidenceSource {
  /** Resolve and schema-validate the exact revision artifact for this pass (for example
   * through ctx.artifacts). hash is the verified digest of the stored revision bytes. */
  revision(ctx: GateContext): Promise<{ pin: DesignRevision; hash: string } | undefined>;
  visual(ctx: GateContext, pin: DesignRevision): Promise<RenderPair | undefined>;
  pixels(digest: string, ctx: GateContext): Promise<Uint8Array | undefined>;
  /** Require successful complete scans with the pinned axe configuration and story corpus. */
  axe(ctx: GateContext, pin: DesignRevision): Promise<AxeReport | undefined>;
  /** Extract all in-scope component declarations and normalize each color, spacing and
   * typography value. Unresolved or unsupported values must be reported as violations
   * through the original value, or make extraction unavailable. */
  tokens(ctx: GateContext, pin: DesignRevision): Promise<TokenReport | undefined>;
  /** Resolve an active, eligible designer decision for this exact evidence digest in scope. */
  reviewedVisualDiff?(digest: string, ctx: GateContext): Promise<boolean>;
}
