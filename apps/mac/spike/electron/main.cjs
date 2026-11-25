// ADR-0010 spike: the minimal Mac shell on Electron. The same features as ../electrobun:
// a window on SPIKE_URL, a menu-bar title, one notification, a URL scheme, the login-item API.
// It writes what it observed as JSON lines to SPIKE_REPORT so measure.ts can read them.
const { app, BrowserWindow, Notification, Tray, nativeImage } = require("electron");
const { appendFileSync } = require("node:fs");

const t0 = Date.now();
const url = process.env.SPIKE_URL || "about:blank";
const reportFile = process.env.SPIKE_REPORT;
const scheme = "agentrail-spike-electron";

function report(kind, data) {
  const line = JSON.stringify({ shell: "electron", kind, at: Date.now(), ...data });
  if (reportFile) appendFileSync(reportFile, `${line}\n`);
  else console.log(line);
}

// Deep links: macOS delivers them through open-url, before or after ready.
app.on("open-url", (event, link) => {
  event.preventDefault();
  report("open-url", { url: link });
});

app.whenReady().then(() => {
  report("ready", { sinceProcessStartMs: Date.now() - t0 });
  report("protocol", { registered: app.setAsDefaultProtocolClient(scheme) });
  // Read only: setting it would change this Mac's login items.
  const login = app.getLoginItemSettings();
  report("login-item", { api: "app.setLoginItemSettings", status: login.status ?? null });

  const tray = new Tray(nativeImage.createEmpty());
  tray.setTitle("3");
  report("tray", { title: "3" });

  const win = new BrowserWindow({ width: 1200, height: 800, title: "Factory (Electron spike)" });
  win.webContents.once("did-finish-load", () => {
    report("loaded", { url });
    if (Notification.isSupported()) {
      const n = new Notification({ title: "Needs you", body: "Spike notification" });
      n.on("click", () => report("notification-click", {}));
      n.on("show", () => report("notification-shown", {}));
      n.on("failed", (_e, error) => report("notification-failed", { error }));
      n.show();
    }
  });
  win.loadURL(url);
  app.on("window-all-closed", () => {});
  // Keep a reference so the tray isn't collected.
  globalThis.spikeTray = tray;
});
