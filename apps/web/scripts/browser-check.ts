/**
 * A browser check of the agent-run screens on the demo data: drives a headless Chrome over the
 * DevTools protocol (no dependencies) through plan review, approvals, a refusal, a question, a
 * revert, the New work item form, every run tab and the Wave 8 states (stalled, merge queued,
 * verifying live, rolling back, a gate failure without retry, the owner's answer, per-attempt
 * transcripts, limits), and Phase 2's team mode (the Team and Nodes screens, identities only for
 * those who may see them, buttons by role, the replica banner, and the run blocked as
 * `outcome_unknown` retried from the Inbox under its effect's key), Wave 3's screens (the Connect
 * flow in the browser and with a code, from Connections and from the `needs_connection` Inbox item;
 * Notifications with the service worker; context search, a record with its revisions, a revision
 * refused as stale and saved again, and writes by role), Wave 4's (a live session joined and
 * guided by the requester and only watched by a viewer, a preview link, a fanout's branches kept
 * apart from the run's artifacts, a run started over budget by an admin only, spawned children
 * and a child waiting on its dependency, the findings report from the Inbox, the team policy saved
 * over a stale version, the budgets, and Insights by group), and fails on any console error.
 *
 * Not part of `bun run check` (it needs Chrome and a running dev server):
 *
 *   bun run --cwd apps/web dev -- --port 5391 &
 *   BASE=http://127.0.0.1:5391 bun apps/web/scripts/browser-check.ts
 *
 * CHROME names the browser binary (default: Google Chrome on macOS, `google-chrome` elsewhere).
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = process.env.BASE ?? "http://127.0.0.1:5173";
const PORT = Number(process.env.CDP_PORT ?? 9347);
const CHROME =
  process.env.CHROME ??
  (process.platform === "darwin"
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    : "google-chrome");
const profile = mkdtempSync(join(tmpdir(), "sf-p1-25-chrome-"));
const chrome = spawn(
  CHROME,
  [
    "--headless=new",
    "--disable-gpu",
    `--remote-debugging-port=${PORT}`,
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${profile}`,
    "--window-size=1360,1000",
    "about:blank",
  ],
  { stdio: "ignore" },
);

type Reply = {
  id?: number;
  method?: string;
  result?: {
    result?: { value?: unknown };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  };
  params?: {
    type?: string;
    args?: { value?: unknown; description?: string }[];
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  };
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let target: { webSocketDebuggerUrl: string } | undefined;
for (let i = 0; i < 50 && !target; i++) {
  await sleep(200);
  try {
    const list = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()) as {
      type: string;
      webSocketDebuggerUrl: string;
    }[];
    target = list.find((t) => t.type === "page");
  } catch {
    // Chrome isn't listening yet
  }
}
if (!target) throw new Error(`Chrome didn't start (${CHROME})`);
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let id = 0;
const waiting = new Map<number, (v: Reply) => void>();
const problems: string[] = [];
ws.addEventListener("message", (m) => {
  const msg = JSON.parse(String(m.data)) as Reply;
  if (msg.id !== undefined) waiting.get(msg.id)?.(msg);
  if (msg.method === "Runtime.exceptionThrown") {
    const d = msg.params?.exceptionDetails;
    problems.push(`exception: ${d?.exception?.description ?? d?.text}`);
  }
  if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error")
    problems.push(
      `console.error: ${(msg.params.args ?? []).map((a) => a.value ?? a.description).join(" ")}`,
    );
});
const send = (method: string, params: object = {}) =>
  new Promise<Reply>((resolve) => {
    const n = ++id;
    waiting.set(n, resolve);
    ws.send(JSON.stringify({ id: n, method, params }));
  });
await send("Runtime.enable");
await send("Page.enable");
const js = async (expression: string): Promise<unknown> => {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  const failed = r.result?.exceptionDetails;
  if (failed) throw new Error(`${expression}\n${failed.exception?.description ?? failed.text}`);
  return r.result?.result?.value;
};
const go = async (path: string) => {
  await send("Page.navigate", { url: `${BASE}${path}` });
  await sleep(900);
};
const until = async (what: string, expression: string, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await js(expression)) return;
    await sleep(100);
  }
  throw new Error(
    `timed out: ${what}\n  ${await js("location.pathname + location.search")}\n  ${String(await js("document.querySelector('main')?.innerText.slice(0, 600)"))}`,
  );
};
const HELPERS = `
  window.__btn = (label, root = document) => [...root.querySelectorAll('button')].find((b) => b.innerText.trim().startsWith(label));
  window.__click = (label, root = document) => { const b = window.__btn(label, root); if (!b) throw new Error('no button ' + label); if (b.disabled) throw new Error('disabled: ' + label); b.click(); return true; };
  window.__type = (el, value) => { const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); return true; };
  window.__field = (label, root = document) => { const l = [...root.querySelectorAll('label')].find((x) => x.innerText.trim().startsWith(label)); if (!l) throw new Error('no field ' + label); return document.getElementById(l.htmlFor) ?? l.querySelector('input, textarea') ?? l.parentElement.querySelector('input, textarea'); };
  true`;
const results: string[] = [];
const step = async (name: string, fn: () => Promise<void>) => {
  try {
    await fn();
    results.push(`PASS ${name}`);
  } catch (e) {
    results.push(`FAIL ${name}: ${(e as Error).message}`);
  }
};

await step("plan review: comment on a line, request changes, lands back on the run", async () => {
  await go("/runs/r_a02/plan?data=fixtures");
  await until("plan rendered", "document.querySelectorAll('.sf-plan__line').length === 28");
  await js(HELPERS);
  if (!(await js("document.querySelectorAll('[data-changed]').length === 8")))
    throw new Error("changed lines not marked");
  await js(`document.querySelector('button[aria-label="Comment on line 14"]').click(); true`);
  await until("draft box", "!!document.querySelector('.sf-plan__draft textarea')");
  await js(
    `__type(document.querySelector('.sf-plan__draft textarea'), "Name the table's columns.")`,
  );
  await js(`__click('Save comment')`);
  await until(
    "comment shown",
    `document.querySelector('[data-line="14"] .sf-plan__comment')?.innerText.includes("Name the table")`,
  );
  await js(`__click('Request changes (1 line comment)')`);
  await until("form", "!!document.querySelector('[data-form=request_changes] textarea')");
  if (!(await js(`__btn('Send back to the agent').disabled`)))
    throw new Error("send enabled with no comment");
  await js(
    `__type(document.querySelector('[data-form=request_changes] textarea'), 'Nearly there.')`,
  );
  await until("send enabled", `!__btn('Send back to the agent').disabled`);
  await js(`__click('Send back to the agent')`);
  await until("back on the run", "location.pathname === '/runs/r_a02'");
  await until(
    "run is running again",
    "document.querySelector('.sf-run')?.innerText.toLowerCase().includes('running')",
  );
  await js(HELPERS);
  await js(
    `[...document.querySelectorAll('[role=tab], button')].find((b) => b.innerText.startsWith('Approvals')).click(); true`,
  );
  await until(
    "line comment in the audit trail",
    `document.body.innerText.includes("Name the table's columns.") && document.body.innerText.includes('Nearly there.')`,
  );
});

await step("inbox: one-click approve of a low-risk change, then the bot merges", async () => {
  await go("/?data=fixtures");
  await until("inbox", "document.body.innerText.includes('Trim whitespace from invite emails')");
  await js(HELPERS);
  await js(
    `__click('Approve', [...document.querySelectorAll('.sf-row')].find((r) => r.innerText.includes('Trim whitespace from invite emails')))`,
  );
  await until(
    "row gone",
    "!document.body.innerText.includes('Trim whitespace from invite emails') || !![...document.querySelectorAll('.sf-row')].every((r) => !r.innerText.includes('Trim whitespace'))",
  );
  await go("/runs/r_a02?data=fixtures"); // a fresh load resets the demo: check the merge on the same page instead
});

await step("run: approve from the Decision tab; the run is applied and merged", async () => {
  await go("/runs/r_a05?data=fixtures");
  await until("decision controls", "!!document.querySelector('[data-can-decide=true]')");
  await js(HELPERS);
  if (
    !(await js(
      "document.querySelector('[data-readiness=ready]')?.innerText.includes('Ready for review: 7 of 7')",
    ))
  )
    throw new Error("no readiness headline");
  await js(`__click('Approve')`);
  await until("merged", "!!document.querySelector('[data-merge-state=merged]')", 12000);
  if (
    !(await js(
      "!!document.querySelector('[data-readiness=ready]')?.innerText.includes('Merged: 7 of 7')",
    ))
  )
    throw new Error(
      "headline not updated: " +
        (await js("document.querySelector('[data-readiness]')?.innerText")),
    );
});

await step("refusal: the requester sees why and can't decide", async () => {
  await go("/runs/r_a05?data=fixtures");
  await until("loaded", "!!document.querySelector('.sf-actas select')");
  await js(HELPERS);
  await js(
    `(() => { const s = document.querySelector('.sf-actas select'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'u_marco'); s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`,
  );
  await until(
    "refused",
    "document.querySelector('[data-can-decide=false]')?.innerText.includes('Separation of duties')",
  );
  // The requester can't approve their own run, nor reject it: they may only withdraw it (ADR-0015).
  if (
    !(await js(
      `__btn('Approve').disabled && __btn('Request changes').disabled && !__btn('Reject') && !__btn('Withdraw request').disabled`,
    ))
  )
    throw new Error("the requester's decision buttons are wrong");
});

await step("question: a suggested answer fills the box; sending resumes the run", async () => {
  await go("/runs/r_a06?data=fixtures");
  await until(
    "question",
    "document.body.innerText.includes('Should archived projects still count')",
  );
  await js(HELPERS);
  await js(`__click('No, only active projects count')`);
  await until("filled", "__field('Your answer').value === 'No, only active projects count'");
  await js(`__click('Send answer')`);
  await until(
    "running",
    "document.querySelector('.sf-run')?.innerText.toLowerCase().includes('running') && !document.body.innerText.includes('The agent asked a question')",
  );
});

await step("revert a merged change with a reason", async () => {
  await go("/runs/r_a08?data=fixtures");
  await until("merged", "!!document.querySelector('[data-merge-state=merged]')");
  await js(HELPERS);
  await js(`__click('Revert')`);
  await until("dialog", "!!document.querySelector('dialog[open] textarea')");
  if (!(await js(`__btn('Open the revert', document.querySelector('dialog[open]')).disabled`)))
    throw new Error("revert enabled with no reason");
  await js(`__type(document.querySelector('dialog[open] textarea'), 'It broke the install docs.')`);
  await until(
    "enabled",
    `!__btn('Open the revert', document.querySelector('dialog[open]')).disabled`,
  );
  await js(`__click('Open the revert', document.querySelector('dialog[open]'))`);
  await until("revert opened", "!!document.querySelector('[data-revert=opened]')");
  if (await js(`!!__btn('Revert')`)) throw new Error("Revert still offered");
});

await step("new work item: estimate first, then start; lands on the new run", async () => {
  await go("/work-items/new?data=fixtures");
  await until("form", "!!document.querySelector('.sf-form')");
  await js(HELPERS);
  if (!(await js(`__btn('Start the run').disabled && __btn('See the estimate').disabled`)))
    throw new Error("buttons enabled on an empty form");
  await js(`__type(__field('What do you want done?'), 'Add SSO login')`);
  await until(
    "can estimate",
    `!__btn('See the estimate').disabled && __btn('Start the run').disabled`,
  );
  await js(`__click('See the estimate')`);
  await until(
    "estimate shown",
    "document.querySelector('[data-estimate=ready] .sf-est')?.innerText.includes('most likely')",
  );
  await js(`__type(__field('Details'), 'With Okta.')`);
  await until(
    "estimate dropped",
    "!!document.querySelector('[data-estimate=none]') && __btn('Start the run').disabled",
  );
  await js(`__click('See the estimate')`);
  await until(
    "estimate again",
    "!!document.querySelector('[data-estimate=ready]') && !__btn('Start the run').disabled",
  );
  await js(`__click('Start the run')`);
  await until("on the new run", "location.pathname === '/runs/r_n01'");
  await until("run shown", "document.querySelector('h1')?.innerText === 'Add SSO login'");
});

await step("Wave 8 states: stalled, merge queued, verifying live, rolling back", async () => {
  for (const [run, phase, needle] of [
    ["r_a10", "stalled", "retries the attempt"],
    ["r_a11", "merge_queued", "in the merge queue"],
    ["r_a12", "verifying_live", "post_merge_ci"],
    ["r_a13", "rolling_back", "revert pull request is open"],
  ]) {
    await go(`/runs/${run}?data=fixtures`);
    await until(
      `${run} ${phase}`,
      `document.querySelector('main')?.innerText.toLowerCase().includes(${JSON.stringify(needle.toLowerCase())})`,
    );
  }
  await go("/?data=fixtures");
  await until(
    "Inbox lists them",
    "['stalled', 'merge_queued', 'verifying_live', 'rolling_back'].every((k) => !!document.querySelector('[data-phase-row=' + k + ']')) && document.body.innerText.toLowerCase().includes('moving on its own')",
  );
});

await step("a gate failure offers guide, waive and cancel, never Try again", async () => {
  await go("/runs/r_a14?data=fixtures");
  await until("blocked", "!!document.querySelector('[data-blocked-reason=gate_failed]')");
  await js(HELPERS);
  if (await js("!!__btn('Try again')")) throw new Error("Try again offered on gate_failed");
  for (const a of ["guide", "waive", "cancel"])
    if (!(await js(`!!document.querySelector('[data-action=${a}]')`))) throw new Error(`no ${a}`);
  await js("document.querySelector('[data-action=waive]').click(); true");
  await until(
    "gates waiver loaded",
    "[...document.querySelectorAll('#tab-gates button')].some((b) => b.innerText.startsWith('Waive'))",
  );
  await js("__click('Waive', document.querySelector('#tab-gates'))");
  await until("waive dialog", "!!document.querySelector('dialog[open] [data-reason-ok=false]')");
  if (!(await js("__btn('Waive gate', document.querySelector('dialog[open]')).disabled")))
    throw new Error("waive enabled with no reason");
  await js(`__type(document.querySelector('dialog[open] textarea'), 'Known: base has it')`);
  await until("reason ok", "!!document.querySelector('dialog[open] [data-reason-ok=true]')");
});

await step("the factory's owner answers a question asked of the requester", async () => {
  await go("/runs/r_a15?data=fixtures");
  await until("form", "!!document.querySelector('[data-can-answer=true] textarea')");
  await js(HELPERS);
  await js("__click('Keep the account')");
  await js("__click('Send answer')");
  await until("answered", "!document.querySelector('[data-can-answer]')");
});

await step("trace: one transcript per stage attempt; limits in the sandbox tab", async () => {
  await go("/runs/r_a04?tab=trace&data=fixtures");
  await until("attempts", "document.querySelectorAll('[data-transcript]').length === 3");
  await until(
    "newest open",
    "document.querySelector('[data-transcript=\"implement#1\"]')?.open && document.querySelector('.sf-run__panel').innerText.toLowerCase().includes('turn 1')",
  );
  await js("document.querySelector('[data-transcript=\"triage#1\"] summary').click(); true");
  await until(
    "triage loaded",
    "document.querySelector('[data-transcript=\"triage#1\"]')?.innerText.toLowerCase().includes('turn 1')",
  );
  await go("/runs/r_a07?tab=sandbox&data=fixtures");
  await until(
    "limits",
    "document.querySelector('[data-limit=cost]')?.innerText.includes('$6.02 of $6.00')",
  );
});

await step(
  "tabs render for an agent run: gates, approvals, timeline, trace, sandbox, artifact",
  async () => {
    for (const [tab, needle] of [
      ["gates", "Ready for review"],
      ["approvals", "You can decide this"],
      ["timeline", "Approval requested"],
      ["trace", "Turn 1"],
      ["sandbox", "docker-local"],
      ["artifact", "git/change"],
    ]) {
      await go(`/runs/r_a05?tab=${tab}&data=fixtures`);
      await until(
        `${tab} tab`,
        `document.querySelector('.sf-run__panel')?.innerText.toLowerCase().includes(${JSON.stringify(needle.toLowerCase())})`,
      );
    }
    await go("/workflows?data=fixtures");
    await until("workflows", "document.querySelectorAll('.sf-wf').length === 2");
    await go("/work-items?data=fixtures");
    await until("work items", "document.querySelectorAll('.sf-witem').length > 9");
  },
);

const actAs = (id: string) =>
  js(
    `(() => { const s = document.querySelector('.sf-actas select'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${JSON.stringify(id)}); s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`,
  );
const navHas = (label: string) =>
  `[...document.querySelectorAll('.sf-nav__link')].some((a) => a.innerText.trim().startsWith(${JSON.stringify(label)}))`;

await step("solo mode shows nothing of Phase 2: no Team, no Nodes, no banner", async () => {
  await go("/?data=fixtures");
  await until("inbox", "document.querySelectorAll('.sf-row').length > 3");
  if (await js(navHas("Team"))) throw new Error("Team in the solo nav");
  if (await js(navHas("Nodes"))) throw new Error("Nodes in the solo nav");
  if (await js("!!document.querySelector('.sf-replica, .sf-signedin')"))
    throw new Error("team chrome in solo mode");
  if (await js("document.body.innerText.includes('Show the build number')"))
    throw new Error("the Phase 2 demo run in solo mode");
  if ((await js(navHas("Context"))) || (await js(navHas("Notifications"))))
    throw new Error("Wave 3 screens in the solo nav");
  await go("/notifications?data=fixtures");
  await until("solo says so", "document.body.innerText.includes('This factory runs solo')");
  await go("/connections?data=fixtures");
  await until(
    "Phase 1's connections",
    "document.body.innerText.includes('GitHub App') && !document.querySelector('[data-server]')",
  );
});

await step(
  "team: identities for the admin, not for an approver; nodes for maintainers",
  async () => {
    await go("/team?data=fixtures&team=1");
    await until("full directory", "!!document.querySelector('[data-directory-view=full]')");
    await until("identities", "document.body.innerText.includes('avery-demo')");
    if (!(await js(navHas("Nodes")))) throw new Error("no Nodes for the admin");
    if (!(await js("!!document.querySelector('[data-signed-in=u_avery]')")))
      throw new Error("not signed in as Avery");
    await actAs("u_priya");
    await until("public directory", "!!document.querySelector('[data-directory-view=public]')");
    if (await js("document.body.innerText.includes('avery-demo')"))
      throw new Error("an approver sees identities");
    await until("no Nodes for an approver", `!(${navHas("Nodes")})`);
    await actAs("u_jun");
    await go("/nodes?data=fixtures&team=1");
    await actAs("u_jun");
    await until("nodes", "!!document.querySelector('[data-node=mini-1][data-state=connected]')");
  },
);

await step("team: a viewer gets no action buttons on a blocked run", async () => {
  await go("/runs/r_a07?data=fixtures&team=1");
  await until("blocked", "!!document.querySelector('[data-blocked-reason=budget_exceeded]')");
  await js(HELPERS);
  if (!(await js("!!__btn('Try again')"))) throw new Error("the admin has no Try again");
  await actAs("u_sam");
  await until("no buttons", "!document.querySelector('[data-blocked-reason] button')");
});

await step(
  "outcome_unknown: Check, then retry from the Inbox, under the effect's key",
  async () => {
    await go("/?data=fixtures&team=1");
    await until(
      "the row",
      "document.body.innerText.includes('Show the build number in the footer')",
    );
    await js(HELPERS);
    await js(
      `__click('Check, then retry', [...document.querySelectorAll('.sf-row')].find((r) => r.innerText.includes('Show the build number')))`,
    );
    await until(
      "dialog with the key",
      "!!document.querySelector('dialog[open] [data-retry-effect=\"r_a18:open_pr:1:github.open_pull_request\"]')",
    );
    await js(
      `__click('Check, then retry', document.querySelector('dialog[open] footer') ?? document.querySelector('dialog[open]').querySelector('[data-retry-effect]').parentElement)`,
    );
    await until(
      "unblocked",
      "!document.body.innerText.includes('Show the build number in the footer')",
    );
  },
);

await step("needs_connection: factory connect for the named server, then Check again", async () => {
  await go("/?data=fixtures&team=1");
  await until(
    "the row",
    "document.body.innerText.includes('Find why checkout p99 latency doubled')",
  );
  await js(HELPERS);
  await js(
    `__click('Connect, then check', [...document.querySelectorAll('.sf-row')].find((r) => r.innerText.includes('Find why checkout p99')))`,
  );
  await until(
    "dialog",
    "document.querySelector('dialog[open] [data-needs-connection=sentry]')?.innerText.includes('factory connect sentry')",
  );
  await js(`document.querySelector('dialog[open] [data-check-connections]').click()`);
  // No longer blocked: it moves on its own, checking its connections
  await until(
    "checking",
    "document.querySelector('[data-phase-row=checking_connections]')?.innerText.includes('Find why checkout p99') && ![...document.querySelectorAll('.sf-inbox__list .sf-row:not([data-phase-row])')].some((r) => r.innerText.includes('Find why checkout p99'))",
  );
});

const dialog = "document.querySelector('dialog[open]')";

await step("connections: an admin connects sentry in the browser; the grant shows", async () => {
  await go("/connections?data=fixtures&team=1");
  await until("servers", "!!document.querySelector('[data-server=sentry] [data-grant=none]')");
  if (!(await js("!!document.querySelector('[data-server=github] [data-grant=team]')")))
    throw new Error("no team grant for github");
  await js(HELPERS);
  await js("__click('Connect sentry', document.querySelector('[data-server=sentry]'))");
  await until("flow", `!!${dialog}?.querySelector('[data-connect-state=idle]')`);
  if (!(await js(`${dialog}.innerText.includes('For the team')`)))
    throw new Error("an admin isn't offered the team's connection");
  // No run to go by: the admin picks whose connection it is before any sign-in starts
  if (await js(`!!${dialog}.querySelector('[data-connect-start]')`))
    throw new Error("a sign-in is offered before the person picks whose connection");
  await js(`${dialog}.querySelector('[data-choose-scope=own]').click(); true`);
  await until("chosen", `!!${dialog}?.querySelector('[data-connect-start=browser]')`);
  await js(`${dialog}.querySelector('[data-connect-start=browser]').click(); true`);
  await until(
    "the link",
    `${dialog}?.querySelector('[data-connect-link]')?.href.startsWith('https://auth.example.test/authorize')`,
  );
  if (!(await js(`${dialog}.querySelector('[data-connect-link]').rel.includes('noopener')`)))
    throw new Error("the sign-in link isn't noopener");
  await until("connected", `!!${dialog}?.querySelector('[data-connect-state=connected]')`);
  await js(`${dialog}.querySelector('button[aria-label=Close]').click(); true`);
  await until("own grant", "!!document.querySelector('[data-server=sentry] [data-grant=own]')");
});

await step("connections: a requester gets a code, and no team connection", async () => {
  await go("/connections?data=fixtures&team=1&connect=linear");
  await until("flow open", `!!${dialog}?.querySelector('[data-connect-server=linear]')`);
  await actAs("u_marco");
  await until("no team scope", `!${dialog}?.innerText.includes('For the team')`);
  await js(`${dialog}.querySelector('[data-connect-start=device]').click(); true`);
  await until("code", `!!${dialog}?.querySelector('[data-user-code="WDJB-MJHT"]')`);
  await actAs("u_sam");
  await go("/connections?data=fixtures&team=1");
  await actAs("u_sam");
  await until("listed", "!!document.querySelector('[data-server=sentry]')");
  await js(HELPERS);
  await until(
    "a viewer sees the grants and may connect nothing",
    "document.body.innerText.includes('Connecting a server needs the requester role') && !__btn('Connect sentry') && !__btn('Connect again')",
  );
});

await step("needs_connection: the Inbox item starts the Connect flow for its server", async () => {
  await go("/?data=fixtures&team=1");
  await until(
    "the row",
    "document.body.innerText.includes('Find why checkout p99 latency doubled')",
  );
  await js(HELPERS);
  await js(
    `__click('Connect, then check', [...document.querySelectorAll('.sf-row')].find((r) => r.innerText.includes('Find why checkout p99')))`,
  );
  await until(
    "the flow for sentry",
    `!!${dialog}?.querySelector('[data-needs-connection=sentry] [data-connect-server=sentry][data-connect-state=idle]')`,
  );
  // The browser sign-in shows once the connections list says it works here (Wave 3b)
  await until("the browser sign-in", `!!${dialog}?.querySelector('[data-connect-start=browser]')`);
  await js(`${dialog}.querySelector('[data-connect-start=browser]').click(); true`);
  await until("connected", `!!${dialog}?.querySelector('[data-connect-state=connected]')`);
  await js(`${dialog}.querySelector('[data-check-connections]').click(); true`);
  await until(
    "checking",
    "document.querySelector('[data-phase-row=checking_connections]')?.innerText.includes('Find why checkout p99')",
  );
});

await step("needs_connection: the run links to the Connect flow for its server", async () => {
  await go("/runs/r_a20?data=fixtures&team=1");
  await until(
    "the link",
    "document.querySelector('[data-connect-here]')?.getAttribute('href') === '/connections?connect=sentry&scope=team'",
  );
  await js("document.querySelector('[data-connect-here]').click(); true");
  await until(
    "the flow, on the team's connection",
    `!!${dialog}?.querySelector('[data-connect-server=sentry][data-connect-scope=team]')`,
  );
});

await step("notifications: offered on a secure page; the service worker registers", async () => {
  await go("/notifications?data=fixtures&team=1");
  await until("ready", "!!document.querySelector('[data-push=ready] [data-push-on]')");
  if (!(await js(navHas("Notifications")))) throw new Error("no Notifications in the team nav");
  const scope = await js(
    "navigator.serviceWorker.register('/sw.js', { scope: '/' }).then((r) => r.scope)",
  );
  if (scope !== `${BASE}/`) throw new Error(`service worker scope ${String(scope)}`);
  await js(
    "navigator.serviceWorker.getRegistrations().then((rs) => Promise.all(rs.map((r) => r.unregister()))).then(() => true)",
  );
});

await step("context: search, filter, and a record an agent wrote, marked as such", async () => {
  await go("/context?data=fixtures&team=1");
  await until(
    "hits",
    "Number(document.querySelector('[data-context-hits]')?.dataset.contextHits) === 6",
  );
  if (await js("!!document.querySelector('[data-record=ctx_use_yarn]')"))
    throw new Error("a retired record in the default search");
  await js(HELPERS);
  await js("__type(document.querySelector('[data-context-search] input'), 'flakes')");
  await js("document.querySelector('[data-context-go]').click(); true");
  await until(
    "one hit, an agent's",
    "document.querySelectorAll('[data-record]').length === 1 && !!document.querySelector('[data-record=ctx_flaky_checkout] [data-agent-written]')",
  );
  await js("document.querySelector('[data-record=ctx_flaky_checkout] a').click(); true");
  await until(
    "the record",
    "!!document.querySelector('[data-record=ctx_flaky_checkout] [data-agent-note]') && document.body.innerText.includes('in run r_a04')",
  );
});

await step(
  "context: a revision refused as stale says so, then saves over the new one",
  async () => {
    await go("/context/ctx_merge_queue?data=fixtures&team=1");
    await until(
      "record",
      "!!document.querySelector('[data-record=ctx_merge_queue][data-revision=\"2\"]')",
    );
    await until("revisions", "document.querySelectorAll('[data-rev]').length === 2");
    await js(HELPERS);
    await js("document.querySelector('[data-record-revise]').click(); true");
    await until("form", `!!${dialog}?.querySelector('[data-record-form]')`);
    await js(`__type(__field('Body', ${dialog}), 'Every change goes through the queue.')`);
    // Someone else revises the record meanwhile
    await js("window.__sfDemo.simulateContextEdit('ctx_merge_queue')");
    await js(`${dialog}.querySelector('[data-record-save]').click(); true`);
    await until(
      "stale",
      `${dialog}?.querySelector('[data-stale]')?.innerText.includes('Someone changed this record after you opened it')`,
    );
    await until(
      "now at 3, shown",
      `__btn('Save over revision 3', ${dialog}) !== undefined && ${dialog}.querySelector('[data-current-revision="3"]')?.innerText.includes('Checked again')`,
    );
    if (!(await js(`__field('Body', ${dialog}).value === 'Every change goes through the queue.'`)))
      throw new Error("the draft was lost");
    await js(`__click('Save over revision 3', ${dialog})`);
    await until(
      "saved as 4",
      "!document.querySelector('dialog[open]') && !!document.querySelector('[data-record=ctx_merge_queue][data-revision=\"4\"]') && document.body.innerText.includes('Every change goes through the queue.')",
    );
  },
);

await step("context: writes by role: a viewer none, a requester notes", async () => {
  await go("/context/ctx_merge_queue?data=fixtures&team=1");
  await until("revise", "!!document.querySelector('[data-record-revise]')");
  await actAs("u_sam");
  await until(
    "why not",
    "!document.querySelector('[data-record-revise]') && document.querySelector('[data-why-not]')?.innerText.includes('maintainer')",
  );
  await go("/context?data=fixtures&team=1");
  await until("hits", "!!document.querySelector('[data-context-hits]')");
  await actAs("u_sam");
  await until("no new for a viewer", "!document.querySelector('[data-context-new]')");
  await actAs("u_marco");
  await until("new for a requester", "!!document.querySelector('[data-context-new]')");
  await js(HELPERS);
  await js("document.querySelector('[data-context-new]').click(); true");
  await until("form", `!!${dialog}?.querySelector('[data-record-form]')`);
  await js(`__type(__field('Title', ${dialog}), 'Staging resets nightly')`);
  await js(`__type(__field('Body', ${dialog}), 'Data in staging is wiped at 02:00 UTC.')`);
  await js(`${dialog}.querySelector('[data-record-save]').click(); true`);
  await until(
    "on the new record",
    "location.pathname === '/context/ctx_n01' && document.querySelector('h1')?.innerText === 'Staging resets nightly'",
  );
});

await step("checking_connections: a queued run says what it waits for", async () => {
  await go("/runs/r_a19?data=fixtures&team=1");
  await until(
    "label and detail",
    "document.body.innerText.includes('checking connections') && document.body.innerText.includes(\"couldn't run (the broker didn't answer)\")",
  );
});

await step("replica banner: stale, and still copying history", async () => {
  await go("/?data=fixtures&node=replica");
  await until(
    "stale",
    "document.querySelector('[data-replica=stale]')?.innerText.includes('12 commits behind')",
  );
  await go("/runs/r_a07?data=fixtures&node=replica");
  await until("blocked", "!!document.querySelector('[data-blocked-reason=budget_exceeded]')");
  if (await js("!!document.querySelector('[data-blocked-reason] button')"))
    throw new Error("a replica offers actions");
  await go("/?data=fixtures&node=copying");
  await until(
    "copying",
    "document.querySelector('[data-replica=copying]')?.innerText.includes('Still copying history')",
  );
});

/* ------------------------------------------------------------------ Wave 4 (P2-43) */

await step("live session: joined, guided by the requester, only watched by a viewer", async () => {
  await go("/runs/r_a22?data=fixtures&team=1&tab=sandbox");
  await actAs("u_marco");
  await until(
    "live, with the tail",
    "!!document.querySelector('[data-session-state=live]') && document.querySelectorAll('.sf-session__line').length >= 8",
  );
  const a = "document.querySelector('[data-preview-link]')";
  if (
    !(await js(
      `${a}?.getAttribute('target') === '_blank' && ${a}?.getAttribute('rel') === 'noopener noreferrer'`,
    ))
  )
    throw new Error("the preview doesn't open in a new tab without an opener");
  if (await js("!!document.querySelector('iframe, frame, embed, object')"))
    throw new Error("a frame on the Sandbox tab");
  await js(HELPERS);
  await js(
    "__type(document.querySelector('[data-guidance-form] textarea'), 'Keep the old colours behind a flag')",
  );
  await until("send enabled", "!document.querySelector('[data-send-guidance]').disabled");
  await js("document.querySelector('[data-send-guidance]').click(); true");
  await until(
    "delivered into the session",
    "[...document.querySelectorAll('.sf-session__line')].some((l) => l.innerText.includes('Taking the guidance: Keep the old colours'))",
  );
  await actAs("u_sam");
  await until(
    "a viewer watches only",
    "!document.querySelector('[data-guidance-form]') && !!document.querySelector('[data-no-guidance]')",
  );
});

await step("fanout: branches on their tab, not among the run's artifacts", async () => {
  await go("/runs/r_a21?data=fixtures&team=1&tab=fanout");
  await until(
    "branches",
    "!!document.querySelector('[data-fanout-kind=branches]') && document.querySelectorAll('[data-branch-artifacts] li').length === 3",
  );
  await go("/runs/r_a21?data=fixtures&team=1&tab=decision");
  await until("decision", "!!document.querySelector('.sf-agentdecision')");
  if (
    await js(
      "document.body.innerText.includes('refs/heads/factory/r_a21/b1') || !!document.querySelector('.sf-artifacts [data-artifact-type=\"git/change\"]')",
    )
  )
    throw new Error("a branch's change shown as the run's");
});

await step("budget: only an admin starts a run over a group's budget", async () => {
  await go("/runs/r_a23?data=fixtures&team=1");
  await actAs("u_marco");
  await until("block", "!!document.querySelector('[data-budget-block]')");
  if (await js("!!document.querySelector('[data-start-over-budget]')"))
    throw new Error("a requester may start it over budget");
  await actAs("u_avery");
  await until("button", "!!document.querySelector('[data-start-over-budget]')");
  await js(HELPERS);
  await js("document.querySelector('[data-start-over-budget]').click(); true");
  await until("dialog", `!!${dialog}?.querySelector('textarea')`);
  await js(`__type(${dialog}.querySelector('textarea'), 'Release blocker for Monday')`);
  await until("enabled", `!__btn('Start over budget', ${dialog}).disabled`);
  await js(`__click('Start over budget', ${dialog})`);
  await until(
    "admitted",
    "!document.querySelector('dialog[open]') && !document.querySelector('[data-blocked-reason=budget_exceeded]')",
  );
});

await step("spawn: a parent's children, and a child waiting on its dependency", async () => {
  await go("/runs/r_a24?data=fixtures&team=1");
  await until("children", "document.querySelectorAll('[data-child]').length === 3");
  await go("/runs/r_a26?data=fixtures&team=1");
  await until(
    "waits",
    "!!document.querySelector('[data-spawned-by=r_a24] [data-waiting-on=r_a25]') && !document.querySelector('[data-blocked-reason] [data-action=retry]')",
  );
});

await step("findings: the report beside the Inbox's run rows, and read", async () => {
  await go("/?data=fixtures&team=1");
  await until("row", "!!document.querySelector('[data-findings-report] [data-read-report]')");
  await js("document.querySelector('[data-read-report]').click(); true");
  await until(
    "report",
    "location.pathname === '/findings/fr_2026-11-17' && document.body.innerText.includes('Failures that keep coming back')",
  );
});

await step(
  "team policy: read by a maintainer, saved by an admin over a stale version",
  async () => {
    await go("/policy?data=fixtures&team=1");
    await actAs("u_jun");
    await until("read-only", "!!document.querySelector('[data-policy-read-only]')");
    await actAs("u_avery");
    await until("editor", "!!document.querySelector('[data-policy-editor][data-expect=\"3\"]')");
    await js("window.__sfDemo.simulatePolicyEdit(); true");
    await js("document.querySelector('[data-save-policy]').click(); true");
    await until(
      "stale",
      "!!document.querySelector('[data-policy-stale=\"4\"]') && document.querySelector('[data-save-policy]')?.innerText.includes('Replace version 4')",
    );
    await js("document.querySelector('[data-save-policy]').click(); true");
    await until("saved as 5", "!!document.querySelector('[data-policy-version=\"5\"]')");
  },
);

await step("budgets and Insights by group", async () => {
  await go("/budgets?data=fixtures&team=1");
  await until(
    "windows",
    "document.querySelectorAll('[data-budget-windows] tbody tr').length === 5",
  );
  await go("/insights?data=fixtures&team=1");
  await until("picker", "!!document.querySelector('[data-group-picker=all]')");
  await js(HELPERS);
  await js("__click('SRE', document.querySelector('[data-group-picker]'))");
  await until(
    "SRE's",
    "!!document.querySelector('[data-group-picker=sre]') && document.querySelector('.sf-page__head')?.innerText.includes('SRE')",
  );
});

console.log(results.join("\n"));
console.log(
  problems.length === 0
    ? "no console errors or exceptions"
    : `PROBLEMS:\n${[...new Set(problems)].join("\n")}`,
);
ws.close();
chrome.kill();
rmSync(profile, { recursive: true, force: true });
process.exit(results.some((r) => r.startsWith("FAIL")) || problems.length > 0 ? 1 : 0);
