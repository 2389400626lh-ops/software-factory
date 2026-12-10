/**
 * Config Studio draft rehearsal on the web side: the HTTP client posts to the server's rehearse
 * route, and the demo fixture rehearses unsaved drafts and reports the running revision.
 */
import { describe, expect, it } from "vitest";
import { CONFIG_REHEARSE_ROUTE } from "../src/data/config-rehearse.ts";
import { createFixtureStudio } from "../src/data/fixture-studio.ts";
import { createHttpClient } from "../src/data/http-client.ts";
import { FakeEventSource } from "./fake-server.ts";

describe("Config Studio rehearsal client", () => {
  it("posts the draft and the sample work item to the rehearse route", async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({ ok: false, diagnostics: [], changes: [], draft: true }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    };
    const c = createHttpClient({
      fetch,
      EventSource: FakeEventSource,
      me: { kind: "user", id: "alice" },
    });
    const res = await c.configStudio?.rehearse({
      title: "Fix checkout rounding",
      labels: ["payments"],
      scenario: "gates: [failed, satisfied]\n",
      files: [{ path: "workflows/shop.yaml", content: "kind: WorkflowTemplate\n" }],
    });
    expect(res).toEqual({
      ok: true,
      value: { ok: false, diagnostics: [], changes: [], draft: true },
    });
    expect(CONFIG_REHEARSE_ROUTE).toBe("/api/v0/config/rehearse");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(CONFIG_REHEARSE_ROUTE);
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      title: "Fix checkout rounding",
      labels: ["payments"],
      scenario: "gates: [failed, satisfied]\n",
      files: [{ path: "workflows/shop.yaml", content: "kind: WorkflowTemplate\n" }],
    });
  });

  it("demo fixture: an unsaved risk rule adds approval stops; saving marks a restart needed", async () => {
    const { configStudio } = createFixtureStudio();

    const tree = await configStudio.tree();
    expect(tree.ok && tree.value.revision).toMatchObject({ inSync: true, changedPaths: [] });

    const saved = await configStudio.rehearse({
      title: "Fix checkout rounding",
      labels: ["payments"],
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(saved.value.draft).toBe(false);
    expect(saved.value.rehearsal?.approvals.map((a) => a.policy)).toEqual(["review"]);
    expect(
      saved.value.rehearsal?.stages.find((s) => s.stage === "plan_review")?.skippedReason,
    ).toBe("when_false");

    const draft = `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: shop.issue-to-pr, version: 1 }
extends: dev.issue-to-pr@1
spec:
  risk:
    classify:
      - when: "work.labels.exists(l, l == 'payments')"
        tier: high
`;
    const drafted = await configStudio.rehearse({
      title: "Fix checkout rounding",
      labels: ["payments"],
      files: [{ path: "workflows/shop.issue-to-pr.yaml", content: draft }],
    });
    expect(drafted.ok).toBe(true);
    if (!drafted.ok) return;
    expect(drafted.value.draft).toBe(true);
    expect(drafted.value.rehearsal?.risk.at(-1)?.tier).toBe("high");
    expect(drafted.value.rehearsal?.approvals.map((a) => a.policy)).toEqual([
      "plan_review",
      "review_high",
    ]);

    // Rehearsing wrote nothing.
    const still = await configStudio.tree();
    expect(still.ok && still.value.revision?.inSync).toBe(true);

    await configStudio.apply({
      mode: "atomic",
      files: [{ path: "workflows/shop.issue-to-pr.yaml", content: draft }],
    });
    const after = await configStudio.tree();
    expect(after.ok && after.value.revision).toMatchObject({
      inSync: false,
      changedPaths: ["workflows/shop.issue-to-pr.yaml"],
    });
  });
});
