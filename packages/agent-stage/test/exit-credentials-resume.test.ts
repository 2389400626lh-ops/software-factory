// Synthetic harness state for the resume boundary in ADR-0001.
import type { ResumeBundle } from "@agentrail/harness";
import { createLocalProvider } from "@agentrail/sandbox/local";
import { expect, it } from "vitest";
import { canary, matches, spellings } from "../../redteam/test/exit-credentials-canary.ts";
import { archiveState, restoreState } from "../src/resume-state.ts";
import { createSecretGuard } from "../src/secrets.ts";
import { memoryBlobs } from "./support.ts";

it("scrubs registered forge credentials from the archive and restored harness state", async () => {
  const credential = canary("resume-forge");
  const secrets = new Map([["forge", credential]]);
  const guard = createSecretGuard();
  guard.addCredential(credential);
  const blobs = memoryBlobs();
  const provider = createLocalProvider();
  const oldBox = await provider.create({ ttlMs: 30_000 });
  const newBox = await provider.create({ ttlMs: 30_000 });
  try {
    const bundle: ResumeBundle = {
      version: 1,
      harness: "codex",
      driver: "codex-exec",
      runId: "r_exit52",
      stageId: "implement",
      sessionId: "synthetic-session",
      turns: 1,
      cwd: "/w/repo",
      stateFiles: ["old.jsonl"],
      usage: {
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      },
      cost: { usd: 0, source: "estimated" },
    };
    const input = spellings(credential)
      .slice(1)
      .map((form) => `{"marker":"resume progress","credential":"${form}"}\n`)
      .join("");
    expect(matches(input, secrets)).toEqual(["forge"]);
    expect(
      input
        .trimEnd()
        .split("\n")
        .every((line) => JSON.parse(line).credential === credential),
    ).toBe(true);
    await oldBox.files.write("run/old.jsonl", Buffer.from(input));
    const result = await archiveState(oldBox, "run", bundle, blobs, guard.redact);
    if (!result.ok || !result.value.stateArchive) throw Error("missing harness archive");
    const stored = await blobs.get(result.value.stateArchive.hash);
    if (!stored) throw Error("missing harness archive blob");
    const archive = JSON.parse(Buffer.from(stored.content).toString()) as {
      files: { path: string; content: string }[];
    };
    expect(archive.files.map((file) => file.path)).toEqual(["old.jsonl"]);
    const archived = Buffer.from(archive.files[0]?.content ?? "", "base64").toString();
    expect(await restoreState(newBox, "run", result.value, ["new.jsonl"], blobs)).toEqual({
      ok: true,
      value: 1,
    });
    const restored = Buffer.from(await newBox.files.read("run/new.jsonl")).toString();
    for (const output of [archived, restored]) {
      expect(matches(output, secrets)).toEqual([]);
      expect(
        output
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toEqual(
        Array(spellings(credential).length - 1).fill({
          marker: "resume progress",
          credential: "[redacted]",
        }),
      );
    }
  } finally {
    await Promise.all([oldBox.destroy(), newBox.destroy()]);
  }
});
