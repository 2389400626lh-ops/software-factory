import { createGitHubClient, startCheckRun } from "@agentrail/github";
import { createFakeGitHub } from "@agentrail/github/testing";
import { fileCredentialStore } from "@agentrail/github-app";
import { createFakeJudgeModel } from "@agentrail/judge";
import { buildEvaluators } from "@agentrail/verify";
import { expect, it } from "vitest";
import { ctx, PASS } from "../../../judge/test/helpers.ts";
import { judgeFrom } from "../../src/gate.ts";
import { upConnection } from "../../src/up-verify.ts";

it("CLI-01: the token selected by up can publish a check on the configured forge", async () => {
  const repo = "acme/widgets";
  const forge = await createFakeGitHub({ repos: [{ slug: repo }] });
  try {
    const { tokenProvider } = await upConnection(
      undefined,
      {
        ...fileCredentialStore(),
        list: async () => ({ ok: true, value: { apps: [], problems: [] } }),
      },
      "test-token-r1a",
    );
    const client = createGitHubClient({ baseUrl: forge.baseUrl, tokenProvider });
    expect(await startCheckRun(client, repo, "b".repeat(40))).toMatchObject({ ok: true });
  } finally {
    await forge.close();
  }
});

it.skip("JDG-01: the judge built from CLI configuration evaluates its pass_when", async () => {
  const access = judgeFrom({
    FACTORY_JUDGE_PROXY_URL: "https://proxy.example.test",
    FACTORY_JUDGE_PROXY_TOKEN: "test-token-r1a",
    FACTORY_JUDGE_CATALOG: JSON.stringify([{ vendor: "openai", model: "reviewer" }]),
  });
  if (!access || typeof access === "string") throw new Error("expected configured judge");
  const model = createFakeJudgeModel(() => PASS);
  const github = createGitHubClient({
    baseUrl: "https://forge.example.test",
    tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-r1a" }) },
    fetch: async () => {
      throw new Error("unexpected request");
    },
  });
  const judge = buildEvaluators({ github, judge: { ...access, model } }).find((e) =>
    e.kinds.includes("llm_judge"),
  );
  if (!judge) throw new Error("missing judge");
  const result = await judge.evaluate(ctx({ spec: { pass_when: "confidence >= 0.8" } }));
  expect(model.requests).toHaveLength(1);
  expect(result).toMatchObject({ result: "pass" });
});
