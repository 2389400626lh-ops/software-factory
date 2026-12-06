import { createDesignPublicationEffector } from "@agentrail/effectors";
import { createDesignGateEvaluator, type DesignRevision } from "@agentrail/verifier";
import { digestOf, hashBytes, memoryBlobStore, type SchedulerOptions } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { type Stack, start, user } from "./stack.ts";
import { install } from "./workspace.ts";

it("publishes the reviewed revision and invalidates approvals after baseline or Figma movement", async () => {
  const workspace = await install(),
    blobs = memoryBlobStore();
  const pixels = new Uint8Array(4);
  const renderer = {
    viewport: { width: 1, height: 1 },
    browser_version: "recorded",
    fonts_digest: digestOf("fonts"),
    fixtures_digest: digestOf("stories"),
  };
  const baseline = { renderer, stories: [{ story: "button", digest: hashBytes(pixels) }] };
  const axe = {
    renderer_pin_hash: digestOf(renderer),
    axe_version: "4.10",
    stories: ["button"],
    findings: [],
  };
  const registry = { "--text": "color" } as const;
  let pin: DesignRevision;
  let drift = "",
    stack: Stack;
  const revoked = new Set<string>(),
    published: string[] = [];
  const evaluator = createDesignGateEvaluator({
    revision: async () => ({ pin, hash: digestOf(pin) }),
    visual: async () => ({ revision_hash: digestOf(pin), baseline, candidate: baseline }),
    pixels: async (hash) => (hash === hashBytes(pixels) ? pixels : undefined),
    axe: async () => ({ revision_hash: digestOf(pin), baseline: axe, candidate: axe }),
    tokens: async () => ({
      revision_hash: digestOf(pin),
      registry,
      styles: [{ category: "color", value: "var(--text)" }],
    }),
  });
  const effector = createDesignPublicationEffector({
    readRevision: async (hash) => (await blobs.get(hash))?.content,
    reconcile: async () => undefined,
    approval: async (i) => {
      const run = await stack.engine.view(i.runId),
        a = run?.approvals[i.approvalId],
        d = a?.decisions[0];
      const pass = Object.values(run?.passes ?? {}).find((p) => p.stage.id === "verify");
      if (
        !a ||
        !d ||
        a.status !== "satisfied" ||
        pass?.outcome !== "satisfied" ||
        pass.artifactHash !== run?.artifacts.storybook_change?.hash
      )
        return;
      return {
        id: a.approvalId,
        hash: a.bindsTo[0]!.hash,
        verifiedRevisionHash: digestOf(pin),
        active: !revoked.has(i.approvalId),
        designer: d.actor.id === "designer",
        independent: d.actor.id !== run.workItem.requester.id,
        actor: d.actor,
        channel: d.channel,
      };
    },
    observe: async () => ({
      baseline_digest: drift === "baseline" ? digestOf("moved") : pin.baseline_digest,
      figma_revision: drift === "figma" ? "moved" : pin.figma.revision,
      storybook_head_sha: pin.storybook.head_sha,
      changedSinceReview: false,
    }),
    async publishIfCurrent(i) {
      published.push(i.revisionHash);
      return { status: "published", publicationId: "published-1" };
    },
    async invalidateApproval(i) {
      revoked.add(i.approvalId);
    },
  });
  let release: Awaited<
    ReturnType<NonNullable<SchedulerOptions["restrictedPublication"]>["decision"]>
  >;
  stack = await start({
    ...workspace,
    clock: { now: Date.UTC(2026, 11, 1) },
    blobs,
    effectors: [effector],
    domains: { extra: [evaluator] },
    output: (_req, a) => {
      if (a.git)
        pin = {
          figma: { file: "fixture", branch: "component", revision: "revision-1" },
          storybook: { repo: a.git.repo, pr: 1, head_sha: a.git.headSha },
          renderer_pin_hash: digestOf(renderer),
          baseline_digest: digestOf(baseline),
          axe_baseline_digest: digestOf(axe),
          token_registry_digest: digestOf(registry),
        };
      if (a.name === "revision") return pin;
    },
    changes: {
      stats: async () => undefined,
      read: async ({ git, hash }) => ({
        ok: true,
        value: {
          change: {
            artifactHash: hash,
            repo: { slug: git.repo, url: "https://forge.invalid" },
            head: { ref: git.ref, sha: git.headSha },
            base: { ref: git.baseRef, sha: git.baseSha },
            author: { login: "agent", kind: "bot" },
            files: [],
            labels: [],
          },
          reader: { patch: async () => "", readFile: async () => null },
        },
      }),
    },
    scheduler: {
      resolverInputs: async () => ({ teams: { design: [user("designer")] } }),
      restrictedPublication: {
        prepare: async (req) => ({
          bytes: (await blobs.get(req.artifactHash!))!.content,
          destination: "figma/fixture/component",
          submit: (s) => effector.apply(req, s),
        }),
        decision: async () => release,
      },
    },
  });
  try {
    for (const move of ["baseline", "figma", ""]) {
      const id = await stack.submit("design.update", "design-" + move);
      await stack.scheduler.drain();
      const a = await stack.approve(id, "designer");
      const hash = a.bindsTo[0]!.hash;
      release = {
        purpose: "declassify",
        childRunId: id,
        sourceHash: hash,
        derivativeHash: hash,
        outputHash: hash,
        destination: "figma/fixture/component",
        actor: user("designer"),
        canReadSource: true,
      };
      drift = move;
      await stack.scheduler.drain();
      expect(revoked.has(a.approvalId)).toBe(Boolean(move));
      if (!move) expect((await stack.engine.view(id))?.status).toBe("succeeded");
      expect(published).toEqual(move ? [] : [hash]);
    }
  } finally {
    await stack.close();
    await workspace.close();
  }
});
