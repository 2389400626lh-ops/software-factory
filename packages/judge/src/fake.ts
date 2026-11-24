/**
 * A scripted JudgeModel for tests. No network, no model.
 */
import type { JudgeCompletion, JudgeModel, JudgeOutput, JudgeRequest, Usage } from "./types.ts";

export type FakeReply = JudgeCompletion | string | JudgeOutput;

export type FakeJudgeModel = JudgeModel & {
  /** Every request the fake received, in order. */
  readonly requests: JudgeRequest[];
};

const DEFAULT_USAGE: Usage = { inputTokens: 1000, outputTokens: 100, cacheTokens: 0 };

/**
 * `reply` answers each call: a string is returned as the raw text, a JudgeOutput is serialized,
 * a JudgeCompletion is passed through. Strings and outputs are charged `usage`.
 */
export function createFakeJudgeModel(
  reply: (request: JudgeRequest, call: number) => FakeReply | Promise<FakeReply>,
  usage: Usage = DEFAULT_USAGE,
): FakeJudgeModel {
  const requests: JudgeRequest[] = [];
  return {
    requests,
    async complete(request) {
      requests.push(request);
      const r = await reply(request, requests.length);
      if (typeof r === "string") return { ok: true, text: r, usage };
      if ("verdict" in r) return { ok: true, text: JSON.stringify(r), usage };
      return r;
    },
  };
}
