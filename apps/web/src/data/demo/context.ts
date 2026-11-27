/**
 * Synthetic team-context demo data and an in-memory store, in the API's own shapes
 * (`ContextRecordView`, `ContextSearchResponse`, `ContextRecordResponse` in
 * `packages/contracts/src/api.ts`; `ContextRecordContent` in `schemas/v1beta1/events.schema.json`),
 * following `packages/context/README.md` for the rules: a revision names the digest it replaces
 * (`stale_revision` otherwise), a retired record takes no more writes, and searches leave out
 * retired and superseded records unless asked.
 *
 * Fake data only. The digests are made up (not the context service's), and the search is a
 * plain word match, not the service's ranking. Who may write is checked by the caller.
 */
import type {
  ContextRecordChange,
  ContextRecordContent,
  ContextRecordCreate,
  ContextRecordKind,
  ContextRecordResponse,
  ContextRecordView,
  ContextSearchHit,
  ContextSearchResponse,
  ContextWriteInfo,
  ContextWriteResponse,
} from "@agentrail/contracts";
import type { ContextQuery } from "../client.ts";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const iso = (t: number) => new Date(t).toISOString();

/** A made-up `sha256:` digest of a value: stable, 64 hex characters. */
export function demoDigest(value: unknown): string {
  const text = JSON.stringify(value);
  let out = "";
  for (let round = 0; out.length < 64; round++) {
    let h = 0x811c9dc5 ^ round;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    out += h.toString(16).padStart(8, "0");
  }
  return `sha256:${out.slice(0, 64)}`;
}

type Revision = {
  revision: number;
  digest: string;
  status: "active" | "retired";
  content: ContextRecordContent;
  written: ContextWriteInfo;
  retiredReason?: string;
};

type Stored = { id: string; kind: ContextRecordKind; revisions: Revision[] };

export type DemoWrite =
  | { ok: true; value: ContextWriteResponse }
  | {
      ok: false;
      status: 400 | 404 | 409;
      code: "invalid_record" | "unknown_record" | "stale_revision" | "retired";
      error: string;
      current?: string;
    };

export type DemoContext = {
  search(q: ContextQuery): ContextSearchResponse;
  record(id: string): ContextRecordResponse | undefined;
  /** `by` is `user:<id>`; the caller has checked the writer may */
  create(request: ContextRecordCreate, by: string): DemoWrite;
  change(id: string, change: ContextRecordChange, by: string): DemoWrite;
  /** Someone else revises a record (the demo's "stale revision"): appends a line to its body */
  simulateEdit(id: string, by: string): boolean;
  kindOf(id: string): ContextRecordKind | undefined;
};

type Seed = {
  id: string;
  kind: ContextRecordKind;
  /** Each revision: its content, who wrote it, how many days ago */
  revisions: { content: ContextRecordContent; by: string; runId?: string; daysAgo: number }[];
  retired?: { by: string; reason: string; daysAgo: number };
};

const SEEDS: Seed[] = [
  {
    id: "ctx_merge_queue",
    kind: "decision",
    revisions: [
      {
        by: "user:u_jun",
        daysAgo: 40,
        content: {
          scope: { level: "team" },
          title: "Merge to main through the merge queue",
          body: "Every change to `main` goes through the merge queue, so the gates run on what will be merged.\n\n- No direct pushes.\n- A queued change that fails its gates is dropped from the queue.",
          tags: ["merge", "ci"],
        },
      },
      {
        by: "user:u_avery",
        daysAgo: 6,
        content: {
          scope: { level: "team" },
          title: "Merge to main through the merge queue",
          body: "Every change to `main` goes through the merge queue, so the gates run on what will be merged.\n\n- No direct pushes, including admins.\n- A queued change that fails its gates is dropped from the queue.\n- Reverts go through the queue too.",
          tags: ["merge", "ci"],
        },
      },
    ],
  },
  {
    id: "ctx_errors_as_values",
    kind: "convention",
    revisions: [
      {
        by: "user:u_avery",
        daysAgo: 30,
        content: {
          scope: { level: "repository", repository: "acme/shop" },
          title: "Errors are values at module boundaries",
          body: "Return `{ ok: false, error }` where a caller must handle the failure; throw only for programmer errors.",
          tags: ["style", "typescript"],
        },
      },
    ],
  },
  {
    id: "ctx_rotate_webhook",
    kind: "runbook",
    revisions: [
      {
        by: "user:u_jun",
        daysAgo: 12,
        content: {
          scope: { level: "paths", repository: "acme/shop", paths: ["billing/**"] },
          title: "Rotate the payment webhook secret",
          body: "1. Create the new secret in the provider's dashboard.\n2. Add it next to the old one in the vault.\n3. Deploy, then remove the old secret after a day.",
          tags: ["billing", "secrets"],
        },
      },
    ],
  },
  {
    id: "ctx_flaky_checkout",
    kind: "note",
    revisions: [
      {
        by: "agent:implement",
        runId: "r_a04",
        daysAgo: 3,
        content: {
          scope: { level: "paths", repository: "acme/shop", paths: ["web/checkout/**"] },
          title: "The checkout end-to-end test flakes under load",
          body: "Seen twice while implementing: `checkout.spec.ts` times out when the suite runs on 2 CPUs. Re-running passed both times.",
          tags: ["flaky", "tests"],
          runId: "r_a04",
        },
      },
    ],
  },
  {
    id: "ctx_summary_r_a08",
    kind: "run_summary",
    revisions: [
      {
        by: "agent:summarize",
        runId: "r_a08",
        daysAgo: 2,
        content: {
          scope: { level: "repository", repository: "acme/docs" },
          title: "Install docs: what the run changed",
          body: "Moved the install steps into one page and fixed two broken links. The docs build has no link check; one would have caught them.",
          tags: ["docs"],
          runId: "r_a08",
        },
      },
    ],
  },
  {
    id: "ctx_invites_v1",
    kind: "spec",
    revisions: [
      {
        by: "user:u_priya",
        daysAgo: 60,
        content: {
          scope: { level: "repository", repository: "acme/shop" },
          title: "Invite emails (first version)",
          body: "An invite email links to the sign-up page and expires after 7 days.",
          tags: ["invites"],
        },
      },
    ],
  },
  {
    id: "ctx_invites_v2",
    kind: "spec",
    revisions: [
      {
        by: "user:u_priya",
        daysAgo: 9,
        content: {
          scope: { level: "repository", repository: "acme/shop" },
          title: "Invite emails",
          body: "An invite email links to the sign-up page, names who invited you, and expires after 14 days. Addresses are trimmed and lower-cased before sending.",
          tags: ["invites"],
          relations: [{ type: "supersedes", target: "ctx_invites_v1" }],
        },
      },
    ],
  },
  {
    id: "ctx_use_yarn",
    kind: "note",
    revisions: [
      {
        by: "user:u_marco",
        daysAgo: 90,
        content: {
          scope: { level: "team" },
          title: "Use yarn for installs",
          body: "Install dependencies with yarn.",
          tags: ["tooling"],
        },
      },
    ],
    retired: { by: "user:u_jun", reason: "We moved to bun.", daysAgo: 20 },
  },
];

const words = (s: string) =>
  s
    .toLowerCase()
    .split(/[^\p{L}\p{N}_-]+/u)
    .filter((w) => w.length > 0);

/** A literal prefix of a glob: everything before its first wildcard. */
const prefixOf = (glob: string) => glob.split(/[*?]/)[0] ?? "";

/** Do a record's paths and a searched path overlap? (A plain prefix test, for the demo.) */
const pathsOverlap = (globs: readonly string[], path: string) =>
  globs.some((g) => {
    const a = prefixOf(g);
    const b = prefixOf(path);
    return a.startsWith(b) || b.startsWith(a);
  });

export function createDemoContext(now: () => number): DemoContext {
  const start = now();
  const records = new Map<string, Stored>();
  for (const seed of SEEDS) {
    const revisions: Revision[] = seed.revisions.map((r, i) => ({
      revision: i + 1,
      digest: demoDigest({ id: seed.id, kind: seed.kind, content: r.content }),
      status: "active",
      content: r.content,
      written: {
        at: iso(start - r.daysAgo * DAY),
        by: r.by,
        ...(r.runId ? { runId: r.runId } : {}),
      },
    }));
    if (seed.retired) {
      const last = revisions[revisions.length - 1] as Revision;
      revisions.push({
        revision: last.revision + 1,
        digest: demoDigest({ id: seed.id, retired: seed.retired.reason }),
        status: "retired",
        content: last.content,
        written: { at: iso(start - seed.retired.daysAgo * DAY), by: seed.retired.by },
        retiredReason: seed.retired.reason,
      });
    }
    records.set(seed.id, { id: seed.id, kind: seed.kind, revisions });
  }
  let next = 1;

  const head = (r: Stored) => r.revisions[r.revisions.length - 1] as Revision;

  /** Active records that supersede this one (a `supersedes` relation in their current revision). */
  const supersededBy = (id: string) =>
    [...records.values()]
      .filter((r) => {
        const h = head(r);
        return (
          h.status === "active" &&
          (h.content.relations ?? []).some((x) => x.type === "supersedes" && x.target === id)
        );
      })
      .map((r) => r.id);

  const view = (r: Stored): ContextRecordView => {
    const h = head(r);
    const first = r.revisions[0] as Revision;
    return {
      id: r.id,
      kind: r.kind,
      revision: h.revision,
      digest: h.digest,
      status: h.status,
      content: h.content,
      created: first.written,
      written: h.written,
      ...(h.retiredReason ? { retiredReason: h.retiredReason } : {}),
      supersededBy: supersededBy(r.id),
    };
  };

  const snippet = (body: string, q: string[]): string | undefined => {
    const lower = body.toLowerCase();
    const at = q.map((w) => lower.indexOf(w)).find((i) => i >= 0);
    if (at === undefined) return undefined;
    const from = Math.max(0, at - 40);
    const text = body.slice(from, at + 80).replace(/\s+/g, " ");
    return `${from > 0 ? "…" : ""}${text}${at + 80 < body.length ? "…" : ""}`;
  };

  const hit = (r: Stored, q: string[]): ContextSearchHit => {
    const { content, ...rest } = view(r);
    const s = q.length ? snippet(content.body, q) : undefined;
    return {
      ...rest,
      title: content.title,
      scope: content.scope,
      tags: content.tags ?? [],
      ...(content.runId ? { runId: content.runId } : {}),
      ...(s ? { snippet: s } : {}),
    };
  };

  const matches = (r: Stored, q: ContextQuery, terms: string[]): boolean => {
    const v = view(r);
    const c = v.content;
    if (v.status === "retired" && !q.retired) return false;
    if (v.supersededBy.length > 0 && !q.superseded) return false;
    if (q.kind?.length && !q.kind.includes(r.kind)) return false;
    if (q.tag?.length && !q.tag.every((t) => (c.tags ?? []).includes(t))) return false;
    if (q.level && c.scope.level !== q.level) return false;
    if (q.repo && c.scope.level !== "team" && c.scope.repository !== q.repo) return false;
    if (q.path?.length) {
      if (c.scope.level === "paths") {
        const globs = c.scope.paths;
        if (!q.path.some((p) => pathsOverlap(globs, p))) return false;
      }
    }
    if (q.run && c.runId !== q.run && v.written.runId !== q.run) return false;
    if (terms.length) {
      const text = new Set(words(`${c.title} ${c.body} ${(c.tags ?? []).join(" ")}`));
      const hay = `${c.title} ${c.body}`.toLowerCase();
      if (!terms.every((t) => text.has(t) || hay.includes(t))) return false;
    }
    return true;
  };

  const problem = (kind: ContextRecordKind, c: ContextRecordContent): string | undefined => {
    if (!c.title?.trim()) return "A record needs a title";
    if (typeof c.body !== "string" || !c.body.trim()) return "A record needs a body";
    if (kind === "run_summary" && !c.runId) return "A run summary names its run";
    return undefined;
  };

  return {
    search(q) {
      const terms = words(q.q ?? "");
      const all = [...records.values()]
        .filter((r) => matches(r, q, terms))
        .sort((a, b) => head(b).written.at.localeCompare(head(a).written.at));
      const limit = Math.min(100, q.limit ?? 20);
      const offset = Number(q.cursor ?? 0) || 0;
      const page = all.slice(offset, offset + limit).map((r) => hit(r, terms));
      return offset + limit < all.length
        ? { hits: page, next: String(offset + limit) }
        : { hits: page };
    },
    record(id) {
      const r = records.get(id);
      if (!r) return undefined;
      return {
        record: view(r),
        revisions: r.revisions.map((x) => ({
          revision: x.revision,
          digest: x.digest,
          status: x.status,
          written: x.written,
        })),
      };
    },
    create(request, by) {
      const bad = problem(request.kind, request.content);
      if (bad) return { ok: false, status: 400, code: "invalid_record", error: bad };
      const id = `ctx_n${String(next++).padStart(2, "0")}`;
      const digest = demoDigest({ id, kind: request.kind, content: request.content });
      records.set(id, {
        id,
        kind: request.kind,
        revisions: [
          {
            revision: 1,
            digest,
            status: "active",
            content: request.content,
            written: { at: iso(now()), by },
          },
        ],
      });
      return { ok: true, value: { recordId: id, revision: 1, digest } };
    },
    change(id, change, by) {
      const r = records.get(id);
      if (!r) return { ok: false, status: 404, code: "unknown_record", error: `No record ${id}` };
      const h = head(r);
      if (h.status === "retired")
        return { ok: false, status: 409, code: "retired", error: "This record is retired" };
      if (change.expect !== h.digest)
        return {
          ok: false,
          status: 409,
          code: "stale_revision",
          error: "stale_revision",
          current: h.digest,
        };
      const revision = h.revision + 1;
      if (change.kind === "revise") {
        const bad = problem(r.kind, change.content);
        if (bad) return { ok: false, status: 400, code: "invalid_record", error: bad };
        const digest = demoDigest({ id, kind: r.kind, content: change.content, revision });
        r.revisions.push({
          revision,
          digest,
          status: "active",
          content: change.content,
          written: { at: iso(now()), by },
        });
        return { ok: true, value: { recordId: id, revision, digest } };
      }
      const digest = demoDigest({ id, retired: change.reason ?? "", revision });
      r.revisions.push({
        revision,
        digest,
        status: "retired",
        content: h.content,
        written: { at: iso(now()), by },
        ...(change.reason ? { retiredReason: change.reason } : {}),
      });
      return { ok: true, value: { recordId: id, revision, digest } };
    },
    simulateEdit(id, by) {
      const r = records.get(id);
      if (!r || head(r).status === "retired") return false;
      const h = head(r);
      const content = { ...h.content, body: `${h.content.body}\n\nChecked again ${iso(now())}.` };
      const revision = h.revision + 1;
      r.revisions.push({
        revision,
        digest: demoDigest({ id, kind: r.kind, content, revision }),
        status: "active",
        content,
        written: { at: iso(now()), by },
      });
      return true;
    },
    kindOf: (id) => records.get(id)?.kind,
  };
}
