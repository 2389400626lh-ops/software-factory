/**
 * The Mac app's main process (Electrobun 2.0.7, Bun). Thin on purpose: the logic lives in
 * apps/mac/src and is tested there; this file wires it to the window, the menu bar, notifications
 * and deep links.
 *
 * - Starts `factory up --ready-json --parent-pid <this pid>` on a free 127.0.0.1 port and
 *   supervises it (../../../src/supervisor.ts; an older `factory` is started without the flags).
 * - Shows the web UI that engine serves in one window.
 * - Keeps a "Needs you" count in the menu bar from GET inbox + the event stream.
 * - Posts a notification for each new item; clicking it opens that run.
 * - Opens `agentrail://runs/<id>` links.
 * - Demo data (`factory up --demo`): the menu's "Use demo data" (saved in settings.json), or
 *   AGENTRAIL_DEMO=1 in the environment. The dev launcher forwards its mode flags via the environment.
 */
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { InboxItem, NodeView } from "@agentrail/contracts";
import Electrobun, { ApplicationMenu, BrowserWindow, PATHS, Tray, Utils } from "electrobun/main";
import { ownerLoginUrl, ownerTransport } from "../../../src/auth.ts";
import { connectionConfig } from "../../../src/config.ts";
import {
  dispatchDeepLink,
  type EngineStatus,
  engineLine,
  type InboxWatch,
  logFile,
  menuTitle,
  type Notice,
  noticeFor,
  notificationFor,
  notificationRouter,
  reconcileLoginItem,
  runnerEnrollment,
  superviseEngine,
  URL_SCHEME,
  type WatchState,
  watchInbox,
} from "../../../src/index.ts";
import { connectionLine } from "../../../src/present.ts";
import { loginItem } from "./login-item.ts";
import { clearDeliveredNotifications, installNotificationClick } from "./notification-click.ts";

// Identity from the build (electrobun.config.ts): a dev build is co.agentrail.factory.dev with
// the agentrail-dev:// scheme, so it never shares state or links with an installed copy.
const version = (() => {
  try {
    return JSON.parse(readFileSync(join(PATHS.RESOURCES_FOLDER, "version.json"), "utf8")) as {
      identifier?: string;
      channel?: string;
    };
  } catch {
    return {};
  }
})();
const DEV = version.channel === "dev";
const APP_ID = version.identifier ?? "co.agentrail.factory";
const APP_NAME = DEV ? "Agentrail Factory (dev)" : "Agentrail Factory";
const SCHEME = DEV ? `${URL_SCHEME}-dev` : URL_SCHEME;
const support = join(homedir(), "Library", "Application Support", APP_ID);
mkdirSync(support, { recursive: true, mode: 0o700 });
const log = logFile(join(homedir(), "Library", "Logs", APP_NAME, "factory-up.log"));
log.write(`[app] ${APP_NAME} starting (pid ${process.pid})`);

// ---- settings ---------------------------------------------------------------------------

const settingsPath = join(support, "settings.json");
/**
 * `demo`: serve demo data. `launchAtLogin`: register the app as a login item (SMAppService);
 * untested until the app is signed, so it has no menu item yet (login-item.ts).
 */
type Settings = { demo?: boolean; launchAtLogin?: boolean; connectionArgs?: string[] };
function readSettings(): Settings {
  try {
    return JSON.parse(readFileSync(settingsPath, "utf8")) as Settings;
  } catch {
    return {};
  }
}
const settings = readSettings();
const args = process.env.AGENTRAIL_MAC_ARGS
  ? JSON.parse(process.env.AGENTRAIL_MAC_ARGS)
  : (settings.connectionArgs ?? []);
const config = connectionConfig(args, join(support, "state"), process.env.AGENTRAIL_MAC_CWD);
const socketFetch = config.ownerSocket ? ownerTransport(config.ownerSocket) : undefined;
let demo =
  config.mode === "solo" &&
  (config.demo || process.env.AGENTRAIL_DEMO === "1" || settings.demo === true);

// Launch at login: only touched when the setting exists, so an unsigned build (every build
// until the Developer ID) never registers or removes a login item by accident.
if (settings.launchAtLogin !== undefined && !DEV) {
  const api = loginItem();
  const outcome = api
    ? reconcileLoginItem(settings.launchAtLogin === true, api)
    : { action: "failed", error: "SMAppService is not available" };
  log.write(`[app] launch at login (${settings.launchAtLogin}): ${JSON.stringify(outcome)}`);
}

// ---- the engine -------------------------------------------------------------------------

/** The engine and web app: bundled in a built app, the checkout's in a dev build. */
function locateEngine(): { command: string[]; webDir?: string; source: string } {
  const override = process.env.AGENTRAIL_FACTORY_CMD;
  if (override) {
    return {
      command: JSON.parse(override) as string[],
      source: "AGENTRAIL_FACTORY_CMD",
      ...(process.env.AGENTRAIL_WEB_DIR ? { webDir: process.env.AGENTRAIL_WEB_DIR } : {}),
    };
  }
  const bundled = join(PATHS.RESOURCES_FOLDER, "app", "engine", "factory");
  if (existsSync(bundled)) {
    const web = join(PATHS.RESOURCES_FOLDER, "app", "web");
    return { command: [bundled], source: "bundled", ...(existsSync(web) ? { webDir: web } : {}) };
  }
  // A dev build sits in apps/mac/shell/build/…: find the checkout above it and run the CLI's
  // TypeScript with the Bun this app ships.
  let dir = PATHS.RESOURCES_FOLDER;
  while (dir !== dirname(dir)) {
    const bin = join(dir, "packages", "cli", "src", "bin.ts");
    if (existsSync(bin)) {
      const web = join(dir, "apps", "web", "dist");
      return {
        command: [process.execPath, bin],
        source: `checkout ${dir}`,
        ...(existsSync(web) ? { webDir: web } : {}),
      };
    }
    dir = dirname(dir);
  }
  return { command: ["factory"], source: "PATH" };
}

const engine = locateEngine();
log.write(`[app] engine: ${engine.command.join(" ")} (${engine.source})`);

/**
 * A `factory up` left behind by a crashed app holds the store's lock: stop it first. A current
 * engine exits by itself within a second of the app dying (`--parent-pid`, passed by the
 * supervisor); this covers an older `factory` that the supervisor starts without that flag.
 */
const pidFile = join(support, "engine.pid");
function stopLeftover() {
  try {
    const pid = Number(readFileSync(pidFile, "utf8"));
    if (!pid) return;
    const command = execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
    }).trim();
    if (command.includes(" up --port ")) {
      log.write(`[app] stopping a leftover engine (pid ${pid})`);
      process.kill(pid, "SIGTERM");
    }
  } catch {
    // No such process: nothing to do.
  }
  rmSync(pidFile, { force: true });
}
if (!config.origin) stopLeftover();

function engineArgs() {
  const args = demo ? ["--demo"] : ["--state-dir", config.stateDir];
  if (config.mode === "coordinator") args.push(...config.coordinatorArgs);
  if (engine.webDir) args.push("--web-dir", engine.webDir);
  return args;
}

let status: EngineStatus = { state: "idle", restarts: 0 };
let supervisor = makeSupervisor();
function makeSupervisor() {
  const { AGENTRAIL_DEMO: _demo, AGENTRAIL_MAC_ARGS: _args, ...env } = process.env;
  return superviseEngine({
    command: engine.command,
    args: engineArgs(),
    env,
    ...(config.origin ? { attachUrl: config.origin } : {}),
    cwd: config.projectDir ?? (config.mode === "coordinator" ? dirname(config.stateDir) : support),
    log: (line) => log.write(line),
    onStatus: onEngineStatus,
  });
}

// ---- inbox and menu bar -----------------------------------------------------------------

let count: number | undefined;
let mine: InboxItem[] = [];
let watch: InboxWatch | undefined;
let watchState: WatchState = "connecting";
let healthNode: NodeView | undefined;
let loginError = false;
let watchedUrl: string | undefined;

const tray = new Tray({ title: "◆ …" });

function onEngineStatus(next: EngineStatus) {
  status = next;
  if (next.state === "running" && next.url) {
    if (next.pid) writeFileSync(pidFile, String(next.pid));
    if (next.url !== watchedUrl) {
      watch?.stop();
      watchedUrl = next.url;
      const origin = next.url;
      let needsReload = false;
      watch = watchInbox({
        baseUrl: next.url,
        ...(socketFetch ? { transport: socketFetch } : {}),
        onHealth: (node) => {
          healthNode = node;
          refreshTray();
        },
        onUpdate: (u) => {
          count = u.count;
          mine = u.mine;
          const notice = noticeFor(u.added);
          if (notice) post(notice);
          greetDemo(u.mine);
          refreshTray();
        },
        onState: (s) => {
          if (s === "stopped") return;
          if (s === "copying" || s === "auth-required" || s === "forbidden") needsReload = true;
          if (s === "live" && win && (needsReload || loginError)) {
            needsReload = false;
            shownUrl = undefined;
            void showEngine(origin);
          }
          watchState = s;
          if (s !== "live") {
            count = undefined;
            mine = [];
          }
          refreshTray();
        },
      });
    }
    showEngine(next.url);
  } else if (next.state !== "running") {
    watch?.stop();
    watch = undefined;
    watchedUrl = undefined;
    shownUrl = undefined;
    opening++;
    healthNode = undefined;
    watchState = "connecting";
    mine = [];
    if (!config.origin && (next.state === "stopped" || next.state === "restarting"))
      rmSync(pidFile, { force: true });
    count = undefined;
  }
  refreshTray();
}

/** What the app shows, for scripts and support: ~/Library/Application Support/<id>/status.json. */
const statusPath = join(support, "status.json");
let lastNotification: { title: string; subtitle: string; path: string; at: string } | undefined;
let lastOpened: string | undefined;
function writeStatus(title: string) {
  try {
    writeFileSync(
      statusPath,
      `${JSON.stringify(
        {
          pid: process.pid,
          demo,
          engine: status,
          mode: config.mode,
          connection: watchState,
          menuBarTitle: title,
          needsYou: count ?? null,
          items: mine.map((i) => ({ id: i.id, kind: i.kind, runId: i.run.id, title: i.title })),
          window: win ? { url: shownUrl ?? null, path: pendingPath } : null,
          lastNotification: lastNotification ?? null,
          lastOpened: lastOpened ?? null,
          notificationClicks: clickable,
          notificationTarget: notifications.target ?? null,
          notificationClicked: notifications.clicks,
        },
        null,
        2,
      )}\n`,
    );
  } catch {}
}

function refreshTray() {
  const title = menuTitle(status, count);
  tray.setTitle(title);
  writeStatus(title);
  const items = mine.slice(0, 6).map((item) => {
    const n = notificationFor(item);
    return {
      type: "normal" as const,
      label: `${n.title}: ${item.title}`,
      action: "open-run",
      data: { runId: item.run.id },
    };
  });
  tray.setMenu([
    {
      type: "normal",
      label:
        count === undefined
          ? "Needs you: not connected"
          : count === 0
            ? "Nothing needs you"
            : `${count} ${count === 1 ? "item needs" : "items need"} you`,
      enabled: false,
    },
    ...items,
    { type: "divider" },
    { type: "normal", label: "Open Factory", action: "open" },
    { type: "normal", label: connectionLine(config.mode, watchState, healthNode), enabled: false },
    ...(loginError
      ? [
          {
            type: "normal" as const,
            label:
              "Owner sign-in failed. Check the state directory and URL, then open Factory again.",
            enabled: false,
          },
        ]
      : []),
    { type: "normal", label: config.origin ?? engineLine(status), enabled: false },
    {
      type: "normal",
      label: "Use demo data",
      action: "toggle-demo",
      enabled: config.mode === "solo",
      checked: demo,
    },
    { type: "normal", label: config.origin ? "Reconnect" : "Restart engine", action: "restart" },
    { type: "normal", label: "Show engine log", action: "logs" },
    ...(mine.length > 0
      ? [{ type: "normal" as const, label: "Send a test notification", action: "test-notify" }]
      : []),
    { type: "divider" },
    { type: "normal", label: `Quit ${APP_NAME}`, action: "quit" },
  ]);
}

tray.on("tray-clicked", (event: unknown) => {
  const { action, data } = ((event as { data?: { action?: string; data?: unknown } }).data ??
    {}) as { action?: string; data?: { runId?: string } };
  switch (action) {
    case "open":
      if (socketFetch) shownUrl = undefined;
      openPath("/");
      break;
    case "open-run":
      if (data?.runId) openPath(`/runs/${data.runId}`);
      break;
    case "toggle-demo":
      demo = !demo;
      demoGreeted = false;
      writeFileSync(settingsPath, JSON.stringify({ ...readSettings(), demo }));
      void switchEngine();
      break;
    case "restart":
      void supervisor.restart();
      break;
    case "logs":
      Utils.openPath(log.path);
      break;
    case "test-notify":
      if (mine[0]) post(noticeFor([mine[0]]) as Notice);
      break;
    case "quit":
      quit();
      break;
  }
});

async function switchEngine() {
  watch?.stop();
  watch = undefined;
  watchedUrl = undefined;
  mine = [];
  count = undefined;
  await supervisor.stop();
  supervisor = makeSupervisor();
  supervisor.start();
}

// ---- notifications ----------------------------------------------------------------------

// One notification at a time: a click can't say which notification it was (notification-click.ts),
// so it opens what the latest one is about (../../../src/notifications.ts). The target is saved,
// so a click on a notification left in Notification Center by an earlier run, which relaunches
// the app, still opens its run.
const notificationPath = join(support, "notification.json");
const notifications = notificationRouter({
  show: (n) =>
    Utils.showNotification({
      title: n.title,
      body: n.body,
      ...(n.subtitle ? { subtitle: n.subtitle } : {}),
    }),
  clearDelivered: clearDeliveredNotifications,
  open: (path) => openPath(path),
  save: (target) => {
    try {
      writeFileSync(notificationPath, JSON.stringify(target));
    } catch {}
  },
  saved: (() => {
    try {
      return JSON.parse(readFileSync(notificationPath, "utf8")) as unknown;
    } catch {
      return undefined;
    }
  })(),
});
const clickable = installNotificationClick(() => {
  const path = notifications.clicked();
  log.write(`[app] notification clicked → ${path}`);
  writeStatus(menuTitle(status, count));
});
log.write(`[app] notification clicks ${clickable ? "handled" : "not handled"}`);

function post(n: Notice) {
  notifications.post(n);
  lastNotification = {
    title: n.title,
    subtitle: n.subtitle,
    path: n.path,
    at: new Date().toISOString(),
  };
  log.write(
    `[app] notification: ${n.title}${n.subtitle ? `: ${n.subtitle}` : ""} (opens ${n.path})`,
  );
}

/**
 * Demo data never adds an inbox item while it plays, so demo mode says once what is waiting;
 * a click opens the oldest item's run.
 */
let demoGreeted = false;
function greetDemo(items: InboxItem[]) {
  if (!demo || demoGreeted || items.length === 0) return;
  demoGreeted = true;
  const first = items[0] as InboxItem;
  post({
    title: `${items.length} ${items.length === 1 ? "item needs" : "items need"} you`,
    subtitle: "Demo data",
    body: first.title,
    path: `/runs/${first.run.id}`,
  });
}

// ---- the window -------------------------------------------------------------------------

let win: BrowserWindow | undefined;
let pendingPath = "/";
let shownUrl: string | undefined;
let opening = 0;
let awaitingLanding = false;

const LOADING = `<!doctype html><meta charset="utf-8"><title>${APP_NAME}</title>
<style>:root{color-scheme:light dark}body{font:15px -apple-system,system-ui;display:grid;
place-items:center;height:100vh;margin:0;color:#666}</style>
<body><p>Starting the factory…</p></body>`;

function ensureWindow(): BrowserWindow {
  if (win) return win;
  const w = new BrowserWindow({
    title: APP_NAME,
    frame: { width: 1280, height: 840 },
    url: null,
    html: LOADING,
    // The web UI talks to the engine over HTTP only: no RPC bridge into this process.
    sandbox: true,
  });
  w.webview.on("dom-ready", () => {
    if (w === win && awaitingLanding && shownUrl) {
      awaitingLanding = false;
      if (pendingPath !== "/") w.webview.loadURL(shownUrl + pendingPath);
    }
  });
  w.on("close", () => {
    if (win === w) {
      win = undefined;
      shownUrl = undefined;
    }
  });
  // Links out of the factory (GitHub PRs, docs) open in the browser, not in this window.
  // Electrobun emits "new-window-open" per webview but leaves it out of `on`'s type.
  const onWebview = w.webview.on.bind(w.webview) as (n: string, h: (e: unknown) => void) => void;
  onWebview("new-window-open", (event: unknown) => {
    const detail = (event as { data?: { detail?: unknown } }).data?.detail;
    const url = typeof detail === "string" ? detail : (detail as { url?: string })?.url;
    if (url && /^https?:\/\//.test(url) && !(status.url && url.startsWith(status.url)))
      Utils.openExternal(url);
  });
  win = w;
  return w;
}

/** Points the window at the engine (on its first start, or a new port after a restart). */
async function showEngine(url: string) {
  const w = ensureWindow();
  if (shownUrl === url) return;
  const attempt = ++opening;
  awaitingLanding = false;
  loginError = false;
  w.webview.setNavigationRules(["^*", `${url}/*`, "about:*"]);
  let target = url + pendingPath;
  if (socketFetch) {
    try {
      target = await ownerLoginUrl(url, socketFetch);
    } catch {
      if (attempt === opening && win === w) {
        loginError = true;
        refreshTray();
      }
      return;
    }
  }
  if (attempt !== opening || win !== w) return;
  shownUrl = url;
  awaitingLanding = Boolean(socketFetch);
  w.webview.loadURL(target);
}

function openPath(path: string) {
  pendingPath = path;
  lastOpened = path;
  const w = ensureWindow();
  if (status.state === "running" && status.url) {
    if (shownUrl !== status.url) showEngine(status.url);
    else if (!awaitingLanding) w.webview.loadURL(`${status.url}${path}`);
  }
  w.show();
  w.focus();
}

// ---- deep links, app menu, quit ---------------------------------------------------------

const exec = promisify(execFile);
const enrollRunner = runnerEnrollment(engine.command, async (file, args) => {
  await exec(file, args, { shell: false });
});
let connectingRunner = false;

async function confirmRunner(origin: string) {
  if (connectingRunner) return false;
  connectingRunner = true;
  try {
    await exec(
      "/usr/bin/osascript",
      [
        "-e",
        "on run argv",
        "-e",
        'display dialog ("Connect a runner to " & item 1 of argv & " and start it as a background service?") with title "Agentrail Factory" buttons {"Cancel", "Connect"} default button "Connect" cancel button "Cancel"',
        "-e",
        "end run",
        "--",
        origin,
      ],
      { shell: false },
    );
    return true;
  } catch {
    connectingRunner = false;
    return false;
  }
}

Electrobun.events.on("open-url", (event: { data: { url: string } }) => {
  void dispatchDeepLink(event.data.url, SCHEME, {
    openPath,
    confirmRunner,
    async enrollRunner(origin, token) {
      try {
        await enrollRunner(origin, token);
        Utils.showNotification({ title: "Agentrail runner connected", body: origin });
      } catch {
        // Child process errors can include the enrollment token and command arguments.
        log.write("[app] runner setup failed");
        Utils.showNotification({
          title: "Agentrail runner setup failed",
          body: "Check runner status in your workspace to continue setup.",
        });
      } finally {
        connectingRunner = false;
      }
    },
  }).catch(() => log.write("[app] deep link could not be opened"));
});

Electrobun.events.on("reopen", () => openPath(pendingPath));

ApplicationMenu.setApplicationMenu([
  {
    submenu: [
      { label: `About ${APP_NAME}`, role: "about" },
      { type: "divider" },
      { label: "Hide", role: "hide" },
      { label: "Hide Others", role: "hideOthers" },
      { type: "divider" },
      { label: `Quit ${APP_NAME}`, role: "quit" },
    ],
  },
  {
    label: "Edit",
    submenu: [
      { role: "undo" },
      { role: "redo" },
      { type: "divider" },
      { role: "cut" },
      { role: "copy" },
      { role: "paste" },
      { role: "selectAll" },
    ],
  },
  {
    label: "Window",
    submenu: [{ role: "minimize" }, { role: "zoom" }, { role: "close" }],
  },
] as Parameters<typeof ApplicationMenu.setApplicationMenu>[0]);

let engineStopped = false;
Electrobun.events.on("before-quit", (event: { response?: { allow: boolean } }) => {
  if (engineStopped) return;
  event.response = { allow: false };
  quit();
});

let quitting = false;
function quit() {
  if (quitting) return;
  quitting = true;
  watch?.stop();
  log.write("[app] quitting: stopping the engine");
  supervisor.stop().finally(() => {
    engineStopped = true;
    if (!config.origin) rmSync(pidFile, { force: true });
    log.write("[app] engine stopped; bye");
    Utils.quit();
  });
}

// ---- go ---------------------------------------------------------------------------------

ensureWindow();
refreshTray();
supervisor.start();
