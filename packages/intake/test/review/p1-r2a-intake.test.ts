import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { nextDue, parseCron } from "../../src/cron.ts";
import { createWorkIntake } from "../../src/index.ts";
import { bot, fakeCoordinator, issueForge, repo } from "../issue-forge.ts";

// INT-01: attribute an observation to the maintainer whose matching label is still present.
it.skip("uses the actor for the active label after a second configured label was removed", async () => {
  const gh = issueForge();
  gh.grant("active-writer", "write");
  gh.grant("former-writer", "write");
  const issue = gh.add({ labels: ["ready"], actor: "active-writer" });
  issue.events.push({ event: "labeled", label: "queue", actor: "former-writer" });
  // The fake's list reflects removal; the recorded events API includes the removal too.
  const coordinator = fakeCoordinator();
  const dir = mkdtempSync(join(tmpdir(), "sf-p1-r2a-issue-"));
  const intake = createWorkIntake({
    onError: (message) => {
      throw Error(message);
    },
    ...gh.connection,
    coordinator,
    botLogin: bot,
    fetch: async (url, init) => {
      const response = await gh.connection.fetch(new URL(String(url)), init ?? {});
      if (!String(url).includes("/events?")) return response;
      const prior = (await response.json()) as unknown[];
      return Response.json([
        ...prior,
        { event: "unlabeled", label: { name: "queue" }, actor: { login: "former-writer" } },
      ]);
    },
    cursorPath: join(dir, "cursor.json"),
    sources: [
      {
        type: "github.issue_labeled",
        filter: { labels: ["ready", "queue"], repos: [repo] },
        workflow: "dev.issue-to-pr",
      },
    ],
  });
  try {
    await intake.poll();
    expect(coordinator.submitted.map((r) => r.requester.id)).toEqual(["active-writer"]);
  } finally {
    await intake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// INT-02: filters can read issue.title; it must be part of a decision's observation identity.
it.skip("reconsiders a previously ignored issue when its title starts matching the source", async () => {
  const gh = issueForge();
  gh.grant("writer", "write");
  const issue = gh.add({ labels: ["factory"], title: "Draft", actor: "writer" });
  const coordinator = fakeCoordinator();
  const dir = mkdtempSync(join(tmpdir(), "sf-p1-r2a-issue-"));
  const intake = createWorkIntake({
    onError: (message) => {
      throw Error(message);
    },
    ...gh.connection,
    coordinator,
    botLogin: bot,
    cursorPath: join(dir, "cursor.json"),
    sources: [
      {
        type: "github.issue_labeled",
        filter: { label: "factory", repos: [repo] },
        when: "issue.title == 'Ready'",
        workflow: "dev.issue-to-pr",
      },
    ],
    cel: (_expr, bindings) => ({
      ok: true,
      value: (bindings.issue as { title: string }).title === "Ready",
    }),
  });
  try {
    await intake.poll();
    expect(coordinator.recorded[0]?.reason).toBe("when_false");
    issue.title = "Ready";
    issue.updatedAt += 60_000;
    await intake.poll();
    expect(coordinator.submitted.map((r) => r.title)).toEqual(["Ready"]);
  } finally {
    await intake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// CRON-01: a leading star affects the Vixie AND/OR rule, but steps still constrain the day set.
it.skip("honors the weekday step in a UTC schedule", () => {
  const parsed = parseCron("0 0 * * */2");
  if (!parsed.ok) throw Error(parsed.error);
  // Sunday (0), Tuesday (2), Thursday (4), Saturday (6).
  expect(nextDue(parsed.value, Date.UTC(2026, 10, 22))).toBe(Date.UTC(2026, 10, 24));
});
