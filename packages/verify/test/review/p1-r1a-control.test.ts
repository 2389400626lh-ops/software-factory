import type { Change } from "@agentrail/gates";
import { expect, it } from "vitest";
import { buildVerifier, memoryEvidenceSink } from "../../src/index.ts";
import { fixtureRepo } from "../support.ts";

it.skip("VER-06: a command inspecting a factory-owned control file sees the base version", async () => {
  const repo = await fixtureRepo("sf-p1-r1a-control-");
  try {
    const path = ".factory/policy/revision.txt";
    const base = await repo.commit({ [path]: "version 1\n" });
    const head = await repo.commit({ [path]: "version 2\n" });
    const change: Change = {
      repo: { slug: "acme/widgets", url: repo.dir },
      base: { sha: base, ref: "main" },
      head: { sha: head, ref: "topic" },
      artifactHash: `sha256:${"a".repeat(64)}`,
      files: [{ path, status: "modified", added: 1, removed: 1, binary: false }],
      author: { kind: "user", login: "octo" },
      labels: [],
    };
    const signal = AbortSignal.timeout(20_000);
    const provider = buildVerifier({
      settings: { isolation: "local" },
      runners: {},
      runner: undefined,
      evidence: memoryEvidenceSink(),
    });
    const pass = await provider(change, { signal });
    try {
      const workspace = await pass.forGate?.(
        {
          name: "revision",
          spec: {
            kind: "command",
            enforcement: "advisory",
            run: "cat .factory/policy/revision.txt",
          },
          definitionDigest: `sha256:${"b".repeat(64)}`,
          timeoutMs: 5000,
        },
        signal,
      );
      if (!workspace) throw new Error("expected an execution workspace");
      try {
        // Only reads two inert text markers. Both revisions contain no executable files.
        const result = await workspace.exec("head", { argv: ["cat", path] }, signal);
        expect(result.code).toBe(0);
        expect(result.stdout.trim()).toBe("version 1");
      } finally {
        await workspace.dispose();
      }
    } finally {
      await pass.dispose();
    }
  } finally {
    await repo.dispose();
  }
});
