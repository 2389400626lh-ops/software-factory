// ADR-0010 spike: the minimal Mac shell on Electrobun. The same features as ../electron:
// a window on SPIKE_URL, a menu-bar title, one notification, a URL scheme (from the config).
// It writes what it observed as JSON lines to SPIKE_REPORT so measure.ts can read them.
import { appendFileSync } from "node:fs";
import Electrobun, { BrowserWindow, Tray, Utils } from "electrobun/main";

const t0 = Date.now();
const url = process.env.SPIKE_URL || "about:blank";
const reportFile = process.env.SPIKE_REPORT;

function report(kind: string, data: Record<string, unknown> = {}) {
  const line = JSON.stringify({ shell: "electrobun", kind, at: Date.now(), ...data });
  if (reportFile) appendFileSync(reportFile, `${line}\n`);
  else console.log(line);
}

Electrobun.events.on("open-url", (event: { data: { url: string } }) => {
  report("open-url", { url: event.data.url });
});

report("ready", { sinceProcessStartMs: Date.now() - t0 });

const tray = new Tray({ title: "3" });
report("tray", { title: "3" });

const win = new BrowserWindow({
  title: "Factory (Electrobun spike)",
  frame: { width: 1200, height: 800 },
  url,
});
let loaded = false;
win.webview.on("dom-ready", () => {
  if (loaded) return;
  loaded = true;
  report("loaded", { url });
  Utils.showNotification({ title: "Needs you", body: "Spike notification" });
  report("notification-shown", { note: "no click callback in the API" });
});

// Keep a reference so the tray isn't collected.
(globalThis as { spikeTray?: unknown }).spikeTray = tray;
