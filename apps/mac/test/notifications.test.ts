import type { InboxItem } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { notificationRouter, type SavedTarget, safePath } from "../src/notifications.ts";
import { type Notice, noticeFor } from "../src/present.ts";

const notice = (path: string, title = "Approval needed"): Notice => ({
  title,
  subtitle: "",
  body: "",
  path,
});

function setup(saved?: unknown) {
  const events: string[] = [];
  const saves: SavedTarget[] = [];
  let t = 1000;
  const router = notificationRouter({
    show: (n) => events.push(`show ${n.path}`),
    clearDelivered: () => events.push("clear"),
    open: (p) => events.push(`open ${p}`),
    save: (s) => saves.push(s),
    saved,
    now: () => t++,
  });
  return { router, events, saves };
}

describe("notificationRouter", () => {
  it("keeps one notification at a time: it clears the delivered ones before each post", () => {
    const { router, events } = setup();
    router.post(notice("/runs/r_a1"));
    router.post(notice("/runs/r_b2"));
    expect(events).toEqual(["clear", "show /runs/r_a1", "clear", "show /runs/r_b2"]);
  });

  it("a click opens the latest notification's run", () => {
    const { router, events } = setup();
    router.post(notice("/runs/r_a1"));
    router.post(notice("/runs/r_b2?tab=gates"));
    events.length = 0;
    expect(router.clicked()).toBe("/runs/r_b2?tab=gates");
    expect(events).toEqual(["open /runs/r_b2?tab=gates"]);
    expect(router.clicks).toBe(1);
  });

  it("a summary of several items opens the inbox", () => {
    const item = (id: string) =>
      ({ kind: "approval", title: `t ${id}`, why: "w", run: { id } }) as unknown as InboxItem;
    const { router } = setup();
    router.post(noticeFor([item("r_x1"), item("r_x2")]) as Notice);
    expect(router.clicked()).toBe("/");
    router.post(noticeFor([item("r_x3")]) as Notice);
    expect(router.clicked()).toBe("/runs/r_x3");
  });

  it("a click with nothing posted opens the inbox", () => {
    const { router, events } = setup();
    expect(router.clicked()).toBe("/");
    expect(events).toEqual(["open /"]);
  });

  it("saves the target, and a relaunched app opens what the saved one was about", () => {
    const first = setup();
    first.router.post(notice("/runs/r_a1"));
    expect(first.saves).toEqual([{ path: "/runs/r_a1", at: 1000 }]);
    const relaunched = setup(JSON.parse(JSON.stringify(first.saves[0])));
    expect(relaunched.router.target).toEqual({ path: "/runs/r_a1", at: 1000 });
    expect(relaunched.router.clicked()).toBe("/runs/r_a1");
  });

  it("ignores a saved target that isn't a path of ours", () => {
    for (const saved of [
      undefined,
      null,
      "x",
      { path: "https://evil.example/", at: 1 },
      { path: "//evil.example/x", at: 1 },
      { path: "/runs/../settings", at: 1 },
      { path: "/runs/r_a1", at: "yesterday" },
      { path: "/connections", at: 1 },
    ]) {
      const { router } = setup(saved);
      expect(router.target, JSON.stringify(saved)).toBeUndefined();
      expect(router.clicked()).toBe("/");
    }
  });

  it("a notice with a path that isn't ours opens the inbox instead", () => {
    const { router } = setup();
    router.post(notice("https://evil.example/"));
    expect(router.clicked()).toBe("/");
  });
});

describe("safePath", () => {
  it("accepts the inbox and run pages, as deep links give them", () => {
    expect(safePath("/")).toBe("/");
    expect(safePath("/runs/r_demo921")).toBe("/runs/r_demo921");
    expect(safePath("/runs/r_demo921?tab=gates")).toBe("/runs/r_demo921?tab=gates");
  });

  it("refuses anything else", () => {
    for (const p of ["", "runs/r_1", "/runs/r_1?tab=nope", "/runs/x", "/runs/r_1/x", 7, null])
      expect(safePath(p), String(p)).toBeUndefined();
  });
});
