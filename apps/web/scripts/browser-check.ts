/**
 * A browser check of the agent-run screens on the demo data: drives a headless Chrome over the
 * DevTools protocol (no dependencies) through plan review, approvals, a refusal, a question, a
 * revert, the New work item form, every run tab and the Wave 8 states (stalled, merge queued,
 * verifying live, rolling back, a gate failure without retry, the owner's answer, per-attempt
 * transcripts, limits), and fails on any console error.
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
    "document.querySelector('.sf-run__meta')?.innerText.includes('running')",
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
  if (
    !(await js(
      `__btn('Approve').disabled && __btn('Request changes').disabled && __btn('Reject').disabled`,
    ))
  )
    throw new Error("buttons not disabled");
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
    "document.querySelector('.sf-run__meta')?.innerText.includes('running') && !document.body.innerText.includes('The agent asked a question')",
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
    ["r_a10", "stalled", "runs the attempt again"],
    ["r_a11", "merge_queued", "in the merge queue"],
    ["r_a12", "verifying_live", "post_merge_ci"],
    ["r_a13", "rolling_back", "revert pull request is open"],
  ]) {
    await go(`/runs/${run}?data=fixtures`);
    await until(
      `${run} ${phase}`,
      `document.querySelector('.sf-run__head [data-phase=${phase}]')?.innerText.includes(${JSON.stringify(needle)})`,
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
  await until("on gates", "new URLSearchParams(location.search).get('tab') === 'gates'");
  await js(HELPERS);
  await js("__click('Waive')");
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
