import { createHash } from "node:crypto";
import type { Change, ChangeReader, EvidenceSink, GateContext, GateSpec } from "@agentrail/gates";

export const fakeChange: Change = {
  artifactHash: "a".repeat(64),
  repo: { url: "/example/repo", slug: "fixture" },
  base: { sha: "b".repeat(40), ref: "base" },
  head: { sha: "c".repeat(40), ref: "head" },
  author: { kind: "user", login: "fixture" },
  files: [],
  labels: [],
};

export const encode = (value: string) => new TextEncoder().encode(value);
export const decode = (content: Uint8Array | string) =>
  typeof content === "string" ? content : new TextDecoder().decode(content);

export function evidenceRecorder() {
  const stored: Parameters<EvidenceSink["put"]>[0][] = [];
  const evidence: EvidenceSink = {
    async put(input) {
      stored.push(input);
      return {
        hash: createHash("sha256").update(input.content).digest("hex"),
        kind: input.kind,
        label: input.label,
        mediaType: input.mediaType,
      };
    },
  };
  return { evidence, stored };
}

export function reader(files: Record<string, string> = {}, patch = ""): ChangeReader {
  return {
    async patch() {
      return patch;
    },
    async readFile(_rev, path) {
      return typeof files[path] === "string" ? encode(files[path]) : null;
    },
  };
}

export function gateContext(spec: GateSpec, options: Partial<GateContext> = {}): GateContext {
  return {
    change: fakeChange,
    gate: { name: spec.kind, spec, definitionDigest: "d".repeat(64), timeoutMs: 30_000 },
    reader: reader(),
    evidence: evidenceRecorder().evidence,
    signal: new AbortController().signal,
    ...options,
  };
}
