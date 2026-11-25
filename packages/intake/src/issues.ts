/** GitHub reads for issue intake: the issue list, who labelled or assigned, and permissions. */
import { createHash } from "node:crypto";
import { roleRank } from "./sources.ts";

export type Get = (
  path: string,
  etag?: string | null,
  allow?: readonly number[],
) => Promise<Response>;

export interface Login {
  login: string;
  bot: boolean;
}
export interface Issue {
  number: number;
  state: "open" | "closed";
  title: string;
  body?: string;
  labels: string[];
  assignees: string[];
  author: Login;
  url: string;
  updatedAt: string;
  /** Changes when what intake matches on changes: state, labels, assignees. */
  fingerprint: string;
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw Error("Malformed GitHub response");
  return value as Record<string, unknown>;
}
function string(value: unknown): string {
  if (typeof value !== "string" || !value) throw Error("Malformed GitHub response");
  return value;
}
export function login(value: unknown): Login {
  const user = object(value);
  const name = string(user.login);
  return { login: name, bot: user.type === "Bot" || /\[bot\]$/i.test(name) };
}

/** `undefined` for a pull request: GitHub's issues API lists both, and PRs are not issues here. */
export function parseIssue(value: unknown): Issue | undefined {
  const issue = object(value);
  if (issue.pull_request !== undefined) return undefined;
  if (typeof issue.number !== "number" || !Number.isSafeInteger(issue.number) || issue.number < 1)
    throw Error("Invalid issue");
  if (issue.state !== "open" && issue.state !== "closed") throw Error("Invalid issue state");
  if (!Array.isArray(issue.labels) || !Array.isArray(issue.assignees ?? []))
    throw Error("Invalid issue");
  // Labels come as objects, or as bare names from some GitHub versions.
  const labels = issue.labels
    .map((l: unknown) => (typeof l === "string" ? l : string(object(l).name)))
    .sort();
  const assignees = ((issue.assignees ?? []) as unknown[]).map((a) => login(a).login).sort();
  const state = issue.state;
  return {
    number: issue.number,
    state,
    title: string(issue.title),
    ...(typeof issue.body === "string" && issue.body ? { body: issue.body } : {}),
    labels,
    assignees,
    author: login(issue.user),
    url: string(issue.html_url),
    updatedAt: string(issue.updated_at),
    fingerprint: createHash("sha256")
      .update(
        JSON.stringify([
          state,
          labels.map((l) => l.toLowerCase()),
          assignees.map((a) => a.toLowerCase()),
        ]),
      )
      .digest("hex"),
  };
}

const maxEventPages = 10;

/**
 * Who asked: the actor of the latest `labeled` event for one of `labels`, or `assigned` event
 * for `assignee`. That is the person who put the issue in front of the factory, not the issue's
 * author. `undefined` when no such event is found.
 */
export async function findRequester(
  get: Get,
  repo: string,
  number: number,
  want: { labels: readonly string[]; assignee?: string },
): Promise<Login | undefined> {
  const labels = new Set(want.labels.map((l) => l.toLowerCase()));
  const assignee = want.assignee?.toLowerCase();
  let path: string | null = `repos/${repo}/issues/${number}/events?per_page=100`;
  let found: Login | undefined;
  for (let page = 0; path && page < maxEventPages; page++) {
    const response = await get(path);
    const data: unknown = await response.json();
    if (!Array.isArray(data)) throw Error("Invalid issue events");
    for (const raw of data) {
      const event = object(raw);
      if (event.actor === null || event.actor === undefined) continue;
      const label = event.label as { name?: unknown } | null | undefined;
      const labelled =
        event.event === "labeled" &&
        typeof label?.name === "string" &&
        labels.has(label.name.toLowerCase());
      const target = event.assignee as { login?: unknown } | null | undefined;
      const assigned =
        event.event === "assigned" &&
        assignee !== undefined &&
        typeof target?.login === "string" &&
        target.login.toLowerCase() === assignee;
      if (labelled || assigned) found = login(event.actor); // events are oldest first
    }
    const next = response.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
    path = next ?? null;
  }
  return found;
}

/**
 * The requester's role on the repository, as a rank (`roleRank`). A custom role falls back to
 * its base permission. Not a collaborator (404): none.
 */
export async function permissionRank(get: Get, repo: string, user: string): Promise<number> {
  const response = await get(
    `repos/${repo}/collaborators/${encodeURIComponent(user)}/permission`,
    null,
    [404],
  );
  if (response.status === 404) return 0;
  const body = object(await response.json());
  const role = roleRank(body.role_name);
  if (role !== undefined) return role;
  const permission = roleRank(body.permission);
  if (permission === undefined) throw Error("Invalid permission response");
  return permission;
}
