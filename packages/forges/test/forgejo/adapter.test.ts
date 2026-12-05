import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createForgejoAdapter, type ForgejoRelayRequest } from "../../src/forgejo/adapter.ts";

const head = "a".repeat(40);
const base = "b".repeat(40);
const binding = {
  tenantId: "t",
  teamId: "team",
  projectId: "p",
  sourceId: "hook",
  origin: "https://forge.example.test",
  repoId: "17",
  repo: "acme/widget",
};
const key = { repoId: binding.repoId, number: 3 };
const prefix = "/api/v1/repos/acme/widget";
const canonical = {
  number: 3,
  title: "Canonical PR",
  body: "Canonical description",
  state: "open",
  merged: false,
  draft: false,
  changed_files: 3,
  head: { sha: head, repo_id: 17, ref: "factory/topic" },
  base: { sha: base, repo_id: 17, ref: "main" },
  user: { id: 6, login: "author" },
  updated_at: "2026-12-04T00:00:00Z",
};
const signal = new AbortController().signal;
const raw = new TextEncoder().encode(
  '{ "number":3, "pull_request":{"number":3,"title":"untrusted"}, "repository":{"id":17} }',
);
const secret = "test-token-webhook";
const sig = createHmac("sha256", secret).update(raw).digest("hex");

function fixture(
  handler: (request: ForgejoRelayRequest) => Response = () => Response.json(canonical),
) {
  const send = vi.fn(async (request: ForgejoRelayRequest) => {
    if (request.path === prefix) return Response.json({ id: 17 });
    return handler(request);
  });
  const adapter = createForgejoAdapter({
    binding: { ...binding, origin: "https://10.42.0.5" },
    transport: { kind: "byo_worker_relay", send },
  });
  return { adapter, send };
}

describe("Forgejo", () => {
  it("authenticates the raw body with either signature header, including during rotation", () => {
    const { adapter } = fixture();
    for (const name of ["X-Forgejo-Signature", "x-gitea-signature"]) {
      expect(
        adapter.webhook.verify(raw, { [name]: sig }, ["test-token-old", secret]),
      ).toMatchObject({
        ok: true,
        digest: expect.stringMatching(/^sha256:/),
      });
    }
  });

  it("rejects tampering, reserialized JSON, missing, wrong and conflicting signatures", () => {
    const { adapter } = fixture();
    const wrong = "0".repeat(64);
    const verify = adapter.webhook.verify;
    const compact = new TextEncoder().encode(
      JSON.stringify(JSON.parse(new TextDecoder().decode(raw))),
    );
    const tampered = raw.slice();
    tampered[5] = 90;
    const signed = { "x-forgejo-signature": sig };
    expect(verify(compact, signed, [secret])).toMatchObject({ ok: false, code: "bad_signature" });
    expect(verify(tampered, signed, [secret])).toMatchObject({ ok: false, code: "bad_signature" });
    expect(verify(raw, {}, [secret])).toMatchObject({ ok: false, code: "missing_signature" });
    expect(verify(raw, { "x-forgejo-signature": wrong }, [secret])).toMatchObject({
      ok: false,
      code: "bad_signature",
    });
    expect(verify(raw, { ...signed, "x-gitea-signature": wrong }, [secret])).toMatchObject({
      ok: false,
      code: "bad_signature",
    });
  });

  it("refuses direct private, loopback and metadata destinations before obtaining credentials", async () => {
    for (const host of ["10.42.0.5", "127.0.0.1", "169.254.169.254", "[::1]", "localhost"]) {
      const credential = vi.fn(() => "test-token-forgejo");
      expect(() =>
        createForgejoAdapter({ binding: { ...binding, origin: `https://${host}` }, credential }),
      ).toThrow(/outbound/i);
      expect(credential).not.toHaveBeenCalled();
    }
  });

  it("uses the enrolled worker for the private origin and rejects its redirect responses", async () => {
    const { adapter, send } = fixture();
    await expect(adapter.webhook.read(raw, signal)).resolves.toMatchObject({
      ok: true,
      change: { head, title: canonical.title },
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        binding: expect.objectContaining({
          origin: "https://10.42.0.5",
          repoId: "17",
          sourceId: "hook",
        }),
        path: `${prefix}/pulls/3`,
      }),
      expect.any(AbortSignal),
    );
    const redirected = fixture(() => Response.redirect("https://127.0.0.1/internal"));
    await expect(redirected.adapter.readChange(key)).rejects.toThrow(/redirect/i);
    expect(redirected.send).toHaveBeenCalledTimes(1);
  });

  it("rejects a repository mismatch in a signed hint and in canonical data", async () => {
    const { adapter, send } = fixture(() =>
      Response.json({ ...canonical, base: { ...canonical.base, repo_id: 99 } }),
    );
    const other = new TextEncoder().encode(
      '{"number":3,"pull_request":{"number":3},"repository":{"id":99}}',
    );
    await expect(adapter.webhook.read(other)).resolves.toMatchObject({
      ok: false,
      code: "malformed",
    });
    expect(send).not.toHaveBeenCalled();
    await expect(adapter.readChange(key)).rejects.toThrow(/repository/i);
  });

  it("publishes status using the exact commit URL and a stable context", async () => {
    const { adapter, send } = fixture(({ method, body }) =>
      method === "GET"
        ? Response.json([])
        : Response.json({
            id: 12,
            status: body?.state,
            context: body?.context,
            target_url: body?.target_url,
          }),
    );
    await expect(
      adapter.publishStatus({
        sha: head,
        state: "passed",
        runId: "run",
        stageId: "stage",
        name: "Build",
        url: "https://factory.example.test/run",
      }),
    ).resolves.toBe("12");
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: `${prefix}/statuses/${head}`,
        method: "POST",
        body: expect.objectContaining({ state: "success", context: expect.stringMatching(/^ar-/) }),
      }),
      expect.any(AbortSignal),
    );
  });

  it("keeps only current-head reviews with provider-authenticated user IDs", async () => {
    const { adapter } = fixture(({ path }) =>
      path.includes("/reviews")
        ? Response.json([
            { id: 1, state: "APPROVED", commit_id: head, user: { id: 4, login: "dev" } },
            { id: 2, state: "APPROVED", commit_id: base, user: { id: 5, login: "old" } },
            {
              id: 3,
              state: "APPROVED",
              commit_id: head,
              dismissed: true,
              user: { id: 9, login: "dismissed" },
            },
            { id: 4, state: "APPROVED", commit_id: head, user: null, team: { id: 8 } },
          ])
        : Response.json(canonical),
    );
    const reviews = await adapter.reviews(key);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({
      head,
      kind: "approved",
      actor: { kind: "forgejo", origin: "https://10.42.0.5", userId: "4", login: "dev" },
    });
  });

  it("paginates against the bound collection without following provider URLs", async () => {
    const { adapter, send } = fixture(({ path }) => {
      if (!path.includes("/files")) return Response.json(canonical);
      return path.endsWith("page=1")
        ? Response.json([{ filename: "a.ts", status: "added" }], {
            headers: { link: '<https://127.0.0.1/private?token=ignored>; rel="next"' },
          })
        : Response.json([
            { filename: "b.ts", previous_filename: "old.ts", status: "renamed" },
            { filename: "c.ts", status: "deleted" },
          ]);
    });
    expect(await adapter.listFiles(key)).toEqual([
      { path: "a.ts", status: "added" },
      { path: "b.ts", status: "renamed", previousPath: "old.ts" },
      { path: "c.ts", status: "removed" },
    ]);
    expect(send.mock.calls.every(([request]) => request.path.startsWith(prefix))).toBe(true);
    expect(new URL(adapter.binding.origin).hostname).toBe("10.42.0.5");
  });
});

it("pins the merge request to the approved SHA and reconciles the canonical PR afterward", async () => {
  let merged = false;
  const { adapter, send } = fixture(({ path, method }) => {
    if (path.endsWith("/merge") && method === "POST") {
      merged = true;
      return new Response(null, { status: 204 });
    }
    return Response.json(
      merged ? { ...canonical, merged: true, state: "closed", merge_commit_sha: head } : canonical,
    );
  });
  const change = await adapter.readChangeState(key);
  await expect(adapter.merge(change)).resolves.toMatchObject({ landed: head, state: "merged" });
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({
      path: `${prefix}/pulls/3/merge`,
      method: "POST",
      body: {
        Do: "fast-forward-only",
        head_commit_id: head,
        force_merge: false,
        merge_when_checks_succeed: false,
        delete_branch_after_merge: false,
      },
    }),
    expect.any(AbortSignal),
  );
});

it("walks poll pages without accepting a cursor from another binding", async () => {
  const { adapter } = fixture(({ path }) =>
    Response.json([{ ...canonical, number: path.endsWith("page=1") ? 3 : 2 }], {
      headers: { "x-total-count": "2" },
    }),
  );
  const first = await adapter.poll();
  expect(first.observations.map((pr) => pr.number)).toEqual([3]);
  const second = await adapter.poll(first.next);
  expect(second.observations.map((pr) => pr.number)).toEqual([2]);
  expect(second.next.page).toBe(1);
  await expect(adapter.poll({ ...first.next, binding: "other" })).rejects.toThrow(/cursor/i);
});

it("marks a WIP pull request ready with a title edit", async () => {
  const draft = { ...canonical, draft: true, title: "wip: [WIP] Canonical PR" };
  const { adapter, send } = fixture(({ method, body }) =>
    Response.json(method === "PATCH" ? { ...canonical, title: body?.title } : draft),
  );
  const change = await adapter.readChangeState(key);
  await expect(adapter.markReady(change)).resolves.toMatchObject({
    draft: false,
    title: canonical.title,
  });
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({
      method: "PATCH",
      body: { title: canonical.title },
    }),
    expect.any(AbortSignal),
  );
});
