import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { ForgeBinding } from "../src/contract.ts";

export const base = "b".repeat(40);
export const head = "a".repeat(40);
export const other = "c".repeat(40);
export const revision = "2026-09-02T12:00:00.000Z";
export const gitlabUser = { id: 42, username: "factory-bot" };
export const bitbucketUser = {
  uuid: "{cccccccc-cccc-cccc-cccc-cccccccccccc}",
  nickname: "factory-bot",
};
export const repoId = "{aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa}";
export const workspaceId = "{bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb}";
export const gitlabBinding: ForgeBinding = {
  origin: "https://gitlab.example",
  repoId: "42",
  repo: "acme/tools",
  sourceId: "gitlab",
  tenantId: "tenant",
  teamId: "team",
  projectId: "project",
};
export const bitbucketBinding: ForgeBinding = {
  ...gitlabBinding,
  origin: "https://bitbucket.org",
  repoId,
  sourceId: "bitbucket",
};

export function gitlabMr(values: Record<string, unknown> = {}) {
  return {
    iid: 2,
    target_project_id: 42,
    source_project_id: 42,
    project_id: 42,
    source_branch: "factory/run/build",
    target_branch: "main",
    state: "opened",
    sha: head,
    title: "Change",
    description: "",
    draft: false,
    merge_when_pipeline_succeeds: false,
    changes_count: "1",
    diff_refs: { head_sha: head, start_sha: base, base_sha: base },
    updated_at: revision,
    web_url: "https://gitlab.example/acme/tools/-/merge_requests/2",
    head_pipeline: { id: 11, sha: head, status: "success" },
    author: gitlabUser,
    ...values,
  };
}
export function bitbucketPr(values: Record<string, unknown> = {}) {
  return {
    id: 2,
    state: "OPEN",
    title: "Change",
    description: "",
    draft: false,
    queued: false,
    source: {
      repository: { uuid: repoId },
      branch: { name: "factory/run/build" },
      commit: { hash: head },
    },
    destination: { repository: { uuid: repoId }, branch: { name: "main" }, commit: { hash: base } },
    links: { html: { href: "https://bitbucket.org/acme/tools/pull-requests/2" } },
    author: bitbucketUser,
    updated_on: revision,
    ...values,
  };
}
export function reply(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}
export async function payload(request: IncomingMessage): Promise<Record<string, unknown>> {
  const data: Buffer[] = [];
  for await (const chunk of request) data.push(chunk);
  return JSON.parse(Buffer.concat(data).toString("utf8"));
}
export async function fakeForge(
  handle: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>,
) {
  const server = createServer((request, response) => {
    Promise.resolve()
      .then(() => handle(request, response))
      .catch(() => reply(response, {}, 500));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing fake forge port");
  const fetchLocal = (url: URL, init: RequestInit) => {
    return fetch(`http://127.0.0.1:${address.port}${url.pathname}${url.search}`, init);
  };
  return {
    fetch: fetchLocal,
    credential: () => "test-token-forge",
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
