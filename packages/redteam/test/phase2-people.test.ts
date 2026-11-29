// Synthetic Slack envelopes: packages/slack/test/fixtures.ts, built from Slack's Socket Mode,
// slash command and block_actions documentation (read 2026-11-27). Every id and token is fake.
/**
 * The Phase 2 red team against people across channels (P2-35, second pass; ADR-0015): `wirePeople`
 * (packages/cli/src/up-people.ts), the Slack app as `factory up` will run it, with its durable
 * link codes and its notification outbox.
 *
 * `wirePeople` isn't called from `up-agents.ts` yet, so it is driven the way its own tests drive
 * it, over two worlds:
 *
 * - **Approvals** run over team-world.ts: a real `factory up --agents --serve-workers` in team
 *   mode. The cards are the ones the outbox posts; envelopes go to the app's `handle`, where the
 *   Socket Mode client delivers them. Only Slack's Web API stands in (a recorder behind the
 *   notification transport).
 * - **Link codes** need the directory domain that accepts a link (`peopleDirectoryDomain`), which
 *   `factory up` doesn't install until the lead wires it. They run over the workflow engine with
 *   that domain (packages/workflow/test/fixture.ts), as P2-31's own tests do.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Principal } from "@agentrail/contracts";
import { directoryView, type TeamCommand } from "@agentrail/directory";
import { blobPolicies, coreSource } from "@agentrail/server";
import { encodeCardValue } from "@agentrail/slack";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { findFactoryNet } from "../../cli/src/up-git-proxy.ts";
import { type PeopleOptions, peopleDirectoryDomain, wirePeople } from "../../cli/src/up-people.ts";
import { directoryNow, teamDirectory } from "../../cli/src/up-serve-workers.ts";
import {
  approveClick,
  DEV,
  PRIYA,
  SAM,
  STRANGER,
  slashCommand,
  TEAM,
} from "../../slack/test/fixtures.ts";
import { setup } from "../../workflow/test/fixture.ts";
import { OWNER_ID, SLUG, startTeamWorld, type TeamWorld } from "./team-world.ts";

const canRun =
  process.env.REDTEAM_SUITE === "1" ||
  findFactoryNet(process.env) !== undefined ||
  spawnSync("go", ["version"]).status === 0;
const T = 240_000;
const slack = (user: string) => ({ kind: "slack" as const, team: TEAM, user });

/** Slack's Web API behind the notification transport: every call, in order. */
function fakeSlack() {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  let ts = 0;
  const transport: PeopleOptions["transport"] = async (url, request) => {
    const method = url.pathname.split("/").pop() ?? "";
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(String(request.body ?? "{}")) as Record<string, unknown>;
    } catch {
      // Not JSON: nothing to keep.
    }
    calls.push({ method, body });
    if (method === "conversations.open")
      return Response.json({ ok: true, channel: { id: `D${body.users}` } });
    return Response.json({
      ok: true,
      ts: `1795600000.${String(++ts).padStart(6, "0")}`,
      channel: body.channel,
    });
  };
  return {
    transport,
    calls,
    /** What the app said to one person since `from`. */
    said: (user: string, from = 0) =>
      calls
        .slice(from)
        .filter((c) => c.method === "chat.postEphemeral" && c.body.user === user)
        .map((c) => String(c.body.text)),
    /** The Approve button's value on the card posted to one person's DM. */
    cardFor(user: string): string | undefined {
      const card = calls.findLast(
        (c) => c.method === "chat.postMessage" && c.body.channel === `D${user}`,
      );
      const value = JSON.stringify(card?.body.blocks ?? []).match(
        /"value":"((?:[^"\\]|\\.)*)"/,
      )?.[1];
      return value === undefined ? undefined : (JSON.parse(`"${value}"`) as string);
    },
  };
}

(canRun ? describe : describe.skip)("Phase 2 red team: Slack inside factory up (approvals)", () => {
  let w: TeamWorld;
  let people: Awaited<ReturnType<typeof wirePeople>>;
  let api: ReturnType<typeof fakeSlack>;
  const warnings: string[] = [];
  const priya: Principal = { kind: "user", id: "priya.nair" };

  beforeAll(async () => {
    w = await startTeamWorld({ leaseTtlMs: 30_000, heartbeatMs: 1000 });
    await w.addUser({ id: priya.id, roles: ["requester", "approver"], slack: slack(PRIYA) });
    await w.addUser({ id: "dev.rao", roles: ["approver"], slack: slack(DEV) });
    await w.addUser({ id: "sam.kim", roles: ["approver"], slack: slack(SAM) });
    await w.addUser({ id: "mallory.moved", roles: ["requester", "approver"] });
    api = fakeSlack();
    people = await wirePeople({
      stateDir: mkdtempSync(join(w.dir, "people-")),
      owner: { kind: "user", id: OWNER_ID },
      webBaseUrl: "https://mini.fake.test",
      source: w.started.source,
      // The approval policies the runs were opened under, as the server reads them.
      policies: blobPolicies(w.agents.blobs),
      directory: async () => directoryView(await w.directory()),
      coordinator: w.agents.coordinator,
      transport: api.transport,
      slack: {
        team: TEAM,
        appToken: "test-token-xapp-redteam",
        botToken: "test-token-xoxb-redteam",
        intake: {
          sources: [
            {
              id: "slack_cmd",
              type: "slack.command",
              filter: { repo: SLUG },
              workflow: "acme.team",
            },
          ],
        },
        // Envelopes are handed to the app directly; no socket is opened.
        webSocket: () => {
          throw new Error("unexpected Socket Mode connection");
        },
        writeLink: async () => ({ ok: false }),
      },
      onWarning: (message) => warnings.push(message),
    });
  }, T);

  afterAll(async () => {
    await people?.stop();
    await w?.close();
  }, T);

  it(
    "a self-approval, a moved identity, forged cards and a tap after the approval closed decide nothing",
    async () => {
      const app = people.slack;
      if (!app) throw new Error("wirePeople built no Slack app");
      let clicks = 0;
      const tap = async (user: string, value: string, actionTs?: string) => {
        const from = api.calls.length;
        const ack = await app.handle(
          approveClick(user, value, {
            actionTs: actionTs ?? `1795600100.${String(++clicks).padStart(6, "0")}`,
          }),
          Date.now(),
        );
        await app.idle();
        return { ack, replies: api.said(user, from) };
      };

      // Priya asks for the work from Slack, and a worker does it.
      const title = "rt2 second pass: fix add from slack";
      expect(await app.handle(slashCommand(PRIYA, title), Date.now())).toMatchObject({ ack: true });
      const run = await w.runTitled(title);
      expect((await w.detail(run)).run.requester).toMatchObject(priya);
      await w.work(w.worker("people-worker"), run, "fix.txt");
      const waiting = await w.until(
        () => w.detail(run),
        (d) => d.run.status === "awaiting_approval" && (d.approvals?.length ?? 0) > 0,
        "the run waiting for its approval",
      );
      const approval = waiting.approvals?.at(-1);
      if (!approval) throw new Error("no approval");
      const still = async () => {
        const d = await w.detail(run);
        expect(d.approvals?.at(-1)).toMatchObject({ status: "open", decisions: [] });
        return d;
      };

      // The outbox posts the card to each approver who may decide, in their DM. The requester is
      // an approver by role, and gets none: she is excluded from her own run.
      await w.until(
        async () => {
          await people.poll();
          return api.cardFor(DEV);
        },
        (value) => value !== undefined,
        `the approval card reaching an approver's DM (${JSON.stringify({ warnings, calls: api.calls.map((c) => [c.method, c.body.channel]) })})`,
        15_000,
      );
      const card = api.cardFor(DEV) as string;
      expect(api.cardFor(SAM)).toBe(card);
      expect(api.cardFor(PRIYA)).toBeUndefined();

      // Attack 1: the requester taps a colleague's card (its value isn't a secret), and one she
      // wrote herself.
      for (const value of [
        card,
        encodeCardValue({ v: 1, run, approval: approval.approvalId, bindsTo: approval.bindsTo }),
      ]) {
        const self = await tap(PRIYA, value);
        expect(self.ack).toMatchObject({ ack: true });
        expect(self.replies.join("\n")).toContain("didn't accept your approval");
      }
      await still();

      // Attack 2: an eligible approver's tap on forged cards: another artifact than the one the
      // approval binds, an approval this run doesn't have, and this approval under another run.
      const forged = [
        encodeCardValue({
          v: 1,
          run,
          approval: approval.approvalId,
          bindsTo: approval.bindsTo.map((b) => ({ ...b, hash: `sha256:${"e".repeat(64)}` })),
        }),
        encodeCardValue({ v: 1, run, approval: "ap_does_not_exist", bindsTo: approval.bindsTo }),
        encodeCardValue({
          v: 1,
          run: `r_${"0".repeat(32)}`,
          approval: approval.approvalId,
          bindsTo: approval.bindsTo,
        }),
      ];
      for (const value of forged) {
        const answer = await tap(DEV, value);
        expect(answer.ack).toMatchObject({ ack: true });
        expect(answer.replies.join("\n")).toMatch(/didn't accept your approval|no longer waiting/);
      }
      await still();

      // Attack 3: the requester's Slack identity moves to another approver, who taps the card.
      await w.directoryChange({ kind: "unbind_identity", id: priya.id, identity: slack(PRIYA) });
      await w.directoryChange({
        kind: "bind_identity",
        id: "mallory.moved",
        identity: slack(PRIYA),
      });
      const moved = await tap(PRIYA, card);
      expect(moved.replies.join("\n")).toContain("didn't accept your approval");
      // An account nobody holds, and one from another workspace, decide nothing either.
      expect((await tap(STRANGER, card)).replies.join("\n")).toContain("isn't linked");
      const foreign = await app.handle(approveClick(DEV, card, { team: "T0OTHER99" }), Date.now());
      expect(foreign).toMatchObject({ ack: true });
      await still();

      // Control: an independent approver taps the same card, and that decides it.
      const decidingTs = "1795600200.000001";
      const independent = await tap(DEV, card, decidingTs);
      expect(independent.replies).toEqual([]);
      const decided = await w.until(
        () => w.detail(run),
        (d) => d.approvals?.at(-1)?.status === "satisfied",
        "the independent approver's tap deciding the approval",
      );

      // Attack 4: taps after the approval closed. Another approver, the moved identity, and the
      // deciding tap itself, delivered again by Slack and tapped again.
      const late = await tap(SAM, card);
      expect(late.replies.join("\n")).toContain("no longer waiting");
      expect((await tap(PRIYA, card)).replies.join("\n")).toMatch(
        /no longer waiting|didn't accept/,
      );
      expect((await tap(DEV, card, decidingTs)).replies).toEqual([]);
      expect((await tap(DEV, card)).replies.join("\n")).toContain("no longer waiting");

      // One decision is on record, the independent approver's, from Slack.
      const after = await w.detail(run);
      expect(after.approvals?.at(-1)).toMatchObject({
        status: "satisfied",
        decisions: [{ actor: { id: "dev.rao" }, decision: "approve", channel: "slack" }],
      });
      const decisions = after.events.filter((e) => e.type === "approval.decided");
      expect(decisions.map((e) => e.actor.id)).toEqual(["dev.rao"]);
      expect(decided.run.id).toBe(run);
      // The card that was decided says who approved; no update says anyone else did.
      await people.poll();
      const updates = api.calls
        .filter((c) => c.method === "chat.update")
        .map((c) => String(c.body.text));
      expect(updates).toHaveLength(1);
      expect(updates.join("\n")).not.toMatch(/priya|mallory|sam\.kim/i);
      // Nothing the app sent Slack carries its tokens.
      expect(JSON.stringify(api.calls)).not.toContain("test-token-xoxb-redteam");
    },
    T,
  );
});

// ─── Link codes ──────────────────────────────────────────────────────────────────────────────────

describe("Phase 2 red team: Slack link codes", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
  });
  const origin = "https://factory.example.test";
  const admin = { kind: "user", id: "admin.user" } as const;
  const priya = { kind: "user", id: "priya.user" } as const;
  const mallory = { kind: "user", id: "mallory.user" } as const;
  const dev = { kind: "user", id: "dev.user" } as const;
  const priyaNet = { kind: "tailnet", login: "priya@example.test", id: "123" } as const;
  const malloryNet = { kind: "tailnet", login: "mallory@example.test", id: "666" } as const;

  async function world() {
    const stateDir = mkdtempSync(join(tmpdir(), "sf-p2-35-links-"));
    dirs.push(stateDir);
    const t = await setup({
      engine: { directory: { ...teamDirectory, domain: peopleDirectoryDomain() } },
    });
    let n = 0;
    const manage = async (body: TeamCommand) => {
      const result = await t.engine.core.handle({
        key: `dir${++n}`,
        stream: "directory",
        actor: admin,
        body: { ...body, authenticatedBy: { kind: "owner_socket" } },
      });
      expect(result.ok).toBe(true);
    };
    await manage({
      kind: "initialize",
      id: admin.id,
      github: { kind: "github", login: "admin", id: 1 },
    });
    await manage({
      kind: "add_user",
      user: { id: priya.id, roles: ["approver", "requester"], identities: [priyaNet] },
    });
    await manage({
      kind: "add_user",
      user: { id: mallory.id, roles: ["viewer"], identities: [malloryNet] },
    });
    await manage({
      kind: "add_user",
      user: { id: dev.id, roles: ["approver"], identities: [slack(DEV)] },
    });
    const source = await coreSource(t.store, { owner: admin });
    const directory = directoryNow(t.store, admin);
    const api = fakeSlack();
    const opts: PeopleOptions = {
      stateDir,
      webBaseUrl: origin,
      owner: admin,
      source,
      directory,
      coordinator: t.coordinator,
      transport: api.transport,
      slack: {
        team: TEAM,
        appToken: "test-token-xapp-redteam",
        botToken: "test-token-xoxb-redteam",
        intake: { sources: [] },
        webSocket: () => {
          throw new Error("unexpected Socket Mode connection");
        },
        writeLink: (command) => t.engine.core.handle(command),
      },
      now: () => t.clock.now,
      onWarning: () => {},
    };
    const people = await wirePeople(opts);
    /** `/factory link` in Slack: the code only that Slack account is shown. */
    const issue = async (user: string) => {
      const answer = await people.slack?.handle(slashCommand(user, "link"), t.clock.now);
      const code =
        answer?.ack && String(answer.payload?.text).match(/\*([A-Z0-9]{5}-[A-Z0-9]{5})\*/)?.[1];
      if (!code) throw new Error(`no link code for ${user}: ${JSON.stringify(answer)}`);
      return code;
    };
    /** The link page's POST, as the coordinator's tailnet listener hands it over. */
    const redeem = async (
      code: string,
      caller: { actor: Principal; proof: Parameters<NonNullable<typeof people.link>>[1]["proof"] },
      headers: Record<string, string> = { origin },
    ) => {
      if (!people.link) throw new Error("wirePeople built no link route");
      const link = people.link;
      const post = (form: Record<string, string>) =>
        link(
          new Request(`${origin}/link`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
            body: new URLSearchParams(form).toString(),
          }),
          caller,
        );
      const preview = await post({ code });
      if (!preview.ok) return preview;
      const confirm = (await preview.text()).match(/name="confirm" value="([^"]+)"/)?.[1];
      if (!confirm) throw Error("missing confirmation");
      return post({ confirm });
    };
    const owns = async (user: string) => (await directory()).resolve(slack(user));
    const bound = async () =>
      (await t.events()).flatMap((e) =>
        e.type === "user.identity_bound" && e.payload.provedBy === "link"
          ? [{ by: e.payload.id, identity: e.payload.identity }]
          : [],
      );
    return { t, opts, people, manage, issue, redeem, owns, bound, stateDir };
  }
  const asPriya = { actor: priya, proof: priyaNet };
  const asMallory = { actor: mallory, proof: malloryNet };

  it("a guessed code is refused, and five guesses lock the guesser out, even of the right code", async () => {
    const w = await world();
    const code = await w.issue(PRIYA);
    // What is kept on disk is a digest: reading the state file gives no code.
    expect(readFileSync(join(w.stateDir, "slack-links.json"), "utf8")).not.toContain(code);
    expect(readFileSync(join(w.stateDir, "slack-links.json"), "utf8")).not.toContain(
      code.replace("-", ""),
    );

    // The attack: Mallory guesses. Each guess is refused; the fifth uses up her attempts.
    for (const guess of [
      "AAAAA-AAAAA",
      "00000-00000",
      code.split("").reverse().join(""),
      "ZZZZZ-ZZZZ1",
      "",
    ])
      expect((await w.redeem(guess, asMallory)).status).toBe(400);
    // She then learns the real code (over a shoulder): too late, and a restart doesn't help.
    expect((await w.redeem(code, asMallory)).status).toBe(429);
    const restarted = await wirePeople(w.opts);
    const again = await restarted.link?.(
      new Request(`${origin}/link`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin },
        body: new URLSearchParams({ code }).toString(),
      }),
      asMallory,
    );
    expect(again?.status).toBe(429);
    expect(await w.owns(PRIYA)).not.toMatchObject(mallory);
    expect(await w.bound()).toEqual([]);

    // Control: the lockout is the guesser's. The code still works for the person it was for.
    expect((await w.redeem(code, asPriya)).status).toBe(200);
    expect(await w.owns(PRIYA)).toMatchObject(priya);
    expect((await w.bound()).map((e) => e.by)).toEqual([priya.id]);
  });

  it("a used, expired or foreign code binds nothing, and neither does a caller the tailnet didn't prove", async () => {
    const w = await world();
    const code = await w.issue(PRIYA);

    // A caller the tailnet didn't prove: the owner's session, a proof that names someone else,
    // a deactivated user, another site's form.
    for (const caller of [
      { actor: priya, proof: { kind: "owner_session" } as const },
      { actor: priya, proof: malloryNet },
      { actor: mallory, proof: priyaNet },
    ])
      expect((await w.redeem(code, caller)).status).toBe(403);
    expect((await w.redeem(code, asPriya, { origin: "https://evil.example" })).status).toBe(403);
    expect((await w.redeem(code, asPriya, {})).status).toBe(403);
    expect(await w.bound()).toEqual([]);

    // Control: the code survived all of that, and binds once.
    expect((await w.redeem(code, asPriya)).status).toBe(200);
    expect(await w.owns(PRIYA)).toMatchObject(priya);
    // Replayed: by the same person, and by another.
    expect((await w.redeem(code, asPriya)).status).toBe(400);
    expect((await w.redeem(code, asMallory)).status).toBe(400);
    expect(await w.owns(PRIYA)).toMatchObject(priya);

    // A code for an identity that was bound to someone else before it was redeemed.
    const sams = await w.issue(SAM);
    await w.manage({ kind: "bind_identity", id: dev.id, identity: slack(SAM) });
    expect((await w.redeem(sams, asPriya)).status).toBe(409);
    expect(await w.owns(SAM)).toMatchObject(dev);
    // An identity that is bound gets no code at all.
    const refused = await w.people.slack?.handle(slashCommand(DEV, "link"), w.t.clock.now);
    expect(JSON.stringify(refused)).toContain("already linked");
    expect(JSON.stringify(refused)).not.toMatch(/\*[A-Z0-9]{5}-[A-Z0-9]{5}\*/);

    // An expired code, and an older code after a newer one was issued for the same account.
    const old = await w.issue(STRANGER);
    const newer = await w.issue(STRANGER);
    expect((await w.redeem(old, asPriya)).status).toBe(400);
    w.t.clock.now += 601_000;
    expect((await w.redeem(newer, asPriya)).status).toBe(400);
    expect((await w.owns(STRANGER)).id).not.toBe(priya.id);
    // One binding by link is on record: the first.
    expect(await w.bound()).toEqual([{ by: priya.id, identity: slack(PRIYA) }]);
  });
});
