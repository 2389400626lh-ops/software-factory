import type {
  DirectoryAuthentication,
  Principal,
  SlackIdentity,
  TailnetIdentity,
} from "@agentrail/contracts";
import type { Command, Domain } from "@agentrail/core";
import {
  type AuthenticatedDirectoryCommand,
  DirectoryCommandError,
  type DirectorySnapshot,
  decideDirectory,
  directoryDomain,
  directoryView,
} from "@agentrail/directory";
import { generateLinkCode, LINK_CODE_TTL_MS, linkCodeDigest } from "@agentrail/slack";
import type { DirectoryView } from "@agentrail/workflow";
import { readLimited } from "../../server/src/app.ts";
import { privateState } from "./up-people-state.ts";

type LinkCommand = {
  kind: "link_slack";
  identity: SlackIdentity;
  authenticatedBy: TailnetIdentity;
};
type LinkCaller = { actor: Principal; proof: DirectoryAuthentication };
export type LinkWriter = (command: Command<LinkCommand>) => Promise<{ ok: boolean }>;

/** Install in the run engine in place of directoryDomain(). Only trusted local code
 * can submit link_slack after consuming a Slack code. The public directory command
 * parser never accepts it. Recheck the tailnet subject and occupancy inside handle. */
export function peopleDirectoryDomain(): Domain<
  AuthenticatedDirectoryCommand | LinkCommand,
  { directory: DirectorySnapshot | null }
> {
  const base = directoryDomain();
  return {
    ...base,
    decide(command, state, now) {
      const { body, actor } = command;
      if (body.kind !== "link_slack") return base.decide({ ...command, body }, state, now);
      const snapshot = state.directory;
      if (
        !snapshot ||
        command.stream !== "directory" ||
        body.authenticatedBy.kind !== "tailnet" ||
        actor.kind !== "user" ||
        !directoryView(snapshot).canActAs(body.authenticatedBy, actor, "read") ||
        !snapshot.users.some((u) => u.id === actor.id && u.status === "active")
      )
        throw new DirectoryCommandError("role_required");
      const result = decideDirectory(snapshot, {
        kind: "bind_identity",
        id: actor.id,
        identity: body.identity,
      });
      if (!result.ok) throw new DirectoryCommandError(result.error);
      return [
        {
          type: "user.identity_bound",
          typeVersion: 1,
          payload: { id: actor.id, identity: body.identity, provedBy: "link" },
        },
      ];
    },
  };
}

type LinkState = {
  codes: { key: string; identity: SlackIdentity; expiresAt: number }[];
  failures: { id: string; count: number; until: number }[];
};

export function peopleLinks(
  path: string,
  write: LinkWriter,
  now: () => number,
  origin: string,
  directory: () => DirectoryView | Promise<DirectoryView>,
) {
  const store = privateState<LinkState>(path, () => ({ codes: [], failures: [] }));
  function current(time: number) {
    const s = store.read();
    s.codes = s.codes.filter((c) => c.expiresAt > time);
    s.failures = s.failures.filter((f) => f.until > time);
    return s;
  }
  function issue(identity: SlackIdentity, time: number) {
    const s = current(time);
    s.codes = s.codes.filter(
      (c) => c.identity.team !== identity.team || c.identity.user !== identity.user,
    );
    if (s.codes.length >= 10_000) throw Error("Too many outstanding link codes");
    const code = generateLinkCode();
    const key = linkCodeDigest(code);
    if (s.codes.some((c) => c.key === key)) throw Error("Could not issue a unique code");
    const expiresAt = time + LINK_CODE_TTL_MS;
    s.codes.push({ key, identity, expiresAt });
    store.write(s);
    return { code, expiresAt };
  }

  /** Mount at /link on the authenticated coordinator listener. Caller comes from WhoIs. */
  async function handle(request: Request, { actor, proof }: LinkCaller): Promise<Response> {
    const reply = (message: string, status: number) =>
      new Response(message, { status, headers: { "cache-control": "no-store" } });
    const view = await directory();
    if (
      proof.kind !== "tailnet" ||
      actor.kind !== "user" ||
      view.mode !== "team" ||
      view.user(actor.id)?.status !== "active" ||
      view.resolve(proof).id !== actor.id
    )
      return reply("Sign in over the tailnet to link your Slack account.", 403);
    if (request.method === "GET")
      return new Response(
        '<!doctype html><html lang="en"><meta charset="utf-8"><title>Link Slack</title><h1>Link your Slack account</h1><form method="post"><label>Code from /factory link <input name="code" maxlength="32" required></label><button>Link account</button></form></html>',
        {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "content-security-policy":
              "default-src 'none'; form-action 'self'; frame-ancestors 'none'",
          },
        },
      );
    if (request.method !== "POST") return reply("Use GET or POST.", 405);
    if (request.headers.get("origin") !== origin) return reply("Invalid origin.", 403);
    if (request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded")
      return reply("Expected a link code form.", 415);
    const body = await readLimited(request, 256);
    if (body === undefined) return reply("Link form is too large.", 413);
    const code = new URLSearchParams(body).get("code") ?? "";
    const time = now();
    const s = current(time);
    let fails = s.failures.find((f) => f.id === actor.id);
    if (fails && fails.count >= 5) return reply("Too many attempts. Try again later.", 429);
    const key = code.length <= 32 ? linkCodeDigest(code) : "";
    const entry = s.codes.find((c) => c.key === key);
    if (!entry) {
      if (!fails) {
        fails = { id: actor.id, count: 0, until: time + LINK_CODE_TTL_MS };
        s.failures.push(fails);
      }
      fails.count++;
      store.write(s);
      return reply("Invalid or expired link code.", 400);
    }
    s.codes = s.codes.filter((c) => c !== entry);
    s.failures = s.failures.filter((f) => f !== fails);
    store.write(s);
    try {
      const result = await write({
        stream: "directory",
        key: `link-slack:${crypto.randomUUID()}`,
        actor: { kind: "user", id: actor.id },
        body: { kind: "link_slack", identity: entry.identity, authenticatedBy: proof },
      });
      if (result.ok) return reply("Slack account linked.", 200);
    } catch (error) {
      if (!(error instanceof DirectoryCommandError)) throw error;
    }
    return reply("The binding was refused. Request a new code to try again.", 409);
  }
  return { issue, handle };
}
