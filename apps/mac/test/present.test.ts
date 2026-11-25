import type { InboxItem } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { engineLine, menuTitle, noticeFor, notificationFor } from "../src/present.ts";

describe("menuTitle", () => {
  it("shows the count while the engine runs", () => {
    expect(menuTitle({ state: "running", restarts: 0 }, 3)).toBe("◆ 3");
    expect(menuTitle({ state: "running", restarts: 0 }, 0)).toBe("◆");
  });
  it("says when there's no count", () => {
    expect(menuTitle({ state: "running", restarts: 0 }, undefined)).toBe("◆ !");
    expect(menuTitle({ state: "restarting", restarts: 1 }, 3)).toBe("◆ …");
    expect(menuTitle({ state: "stopped", restarts: 0 }, 3)).toBe("◆ !");
  });
});

describe("engineLine", () => {
  it("describes each state", () => {
    expect(engineLine({ state: "running", url: "http://127.0.0.1:7347", restarts: 0 })).toBe(
      "Engine running on 127.0.0.1:7347",
    );
    expect(
      engineLine({
        state: "restarting",
        restarts: 1,
        retryInMs: 2000,
        lastExit: { code: 1, signal: null, at: 0 },
      }),
    ).toBe("Engine stopped (exit 1); restarting in 2 s");
  });
});

describe("notificationFor", () => {
  it("names the kind and carries the run to open", () => {
    const item = {
      id: "blocked:r_demo917",
      kind: "blocked",
      title: "Bump eslint to 9.x",
      why: "A protected path changed",
      run: { id: "r_demo917", status: "blocked" },
      mine: true,
    } as unknown as InboxItem;
    expect(notificationFor(item)).toEqual({
      title: "Run blocked",
      subtitle: "Bump eslint to 9.x",
      body: "A protected path changed",
      runId: "r_demo917",
    });
  });
});

describe("noticeFor", () => {
  const item = (n: number) =>
    ({
      id: `blocked:r_${n}`,
      kind: "blocked",
      title: `Run ${n}`,
      why: "Blocked",
      run: { id: `r_${n}` },
      mine: true,
    }) as unknown as InboxItem;

  it("is nothing for nothing", () => {
    expect(noticeFor([])).toBeUndefined();
  });
  it("opens the run for one item", () => {
    expect(noticeFor([item(1)])).toEqual({
      title: "Run blocked",
      subtitle: "Run 1",
      body: "Blocked",
      path: "/runs/r_1",
    });
  });
  it("sums up several and opens the inbox", () => {
    expect(noticeFor([1, 2, 3, 4, 5].map(item))).toEqual({
      title: "5 new items need you",
      subtitle: "",
      body: "Run 1, Run 2, Run 3 and 2 more",
      path: "/",
    });
  });
});
