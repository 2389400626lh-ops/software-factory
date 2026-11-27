/**
 * The factory's service worker: web push only (P2-25's notifier, P2-33). It caches nothing and
 * handles no fetch.
 *
 * A push carries `{ runId, itemId, kind }` (an Inbox item's run, id and kind), never the item's
 * text: the details stay behind the person's sign-in. The notification says what kind of thing
 * needs them; a click opens the run (or the Inbox) in a tab of this app, reusing one if open.
 *
 * Plain JavaScript: Vite copies `public/` as is, and the server serves it from the app's root, so
 * its scope is the whole app.
 */

const TITLE = {
  approval: "An approval is waiting for you",
  stale_approval: "An approval needs a fresh look",
  question: "An agent asked you a question",
  override_request: "An override is waiting for you",
  inconclusive: "A gate needs a person to decide",
  blocked: "A run is blocked",
  returned: "A run came back to you",
};

const RUN_ID = /^r_[A-Za-z0-9]{1,40}$/;
const ITEM_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/** The push's data, checked: anything else is dropped, never shown. */
function readPush(data) {
  let v = {};
  try {
    v = data ? data.json() : {};
  } catch {
    v = {};
  }
  const out = {};
  if (v && typeof v === "object") {
    if (typeof v.runId === "string" && RUN_ID.test(v.runId)) out.runId = v.runId;
    if (typeof v.itemId === "string" && ITEM_ID.test(v.itemId)) out.itemId = v.itemId;
    if (typeof v.kind === "string" && Object.hasOwn(TITLE, v.kind)) out.kind = v.kind;
  }
  return out;
}

/** What a push shows, and where a click on it goes (a path in this app). */
function notificationOf(push) {
  const path = push.runId ? `/runs/${push.runId}` : "/";
  return {
    title: push.kind ? TITLE[push.kind] : "The factory needs you",
    options: {
      body: push.runId ? `Run ${push.runId}. Open it to see the details.` : "Open your Inbox.",
      tag: push.itemId ?? push.runId ?? "factory",
      data: { path },
    },
  };
}

/**
 * Where a click may go, checked after parsing (P2-R3c L1): a URL on this app's own origin whose
 * path is exactly the Inbox (`/`) or one run (`/runs/<run id>`), with no query or fragment.
 * Anything else, including data on notifications shown by an older worker, opens the Inbox.
 */
function targetOf(raw) {
  const inbox = new URL("/", self.location.origin).href;
  if (typeof raw !== "string") return inbox;
  let u;
  try {
    u = new URL(raw, self.location.origin);
  } catch {
    return inbox;
  }
  if (u.origin !== self.location.origin || u.search || u.hash || u.username || u.password)
    return inbox;
  if (u.pathname === "/") return inbox;
  const run = /^\/runs\/([^/]+)$/.exec(u.pathname);
  // Rebuilt from the checked parts alone: no empty "?" or "#" carried over
  return run && RUN_ID.test(run[1]) ? new URL(`/runs/${run[1]}`, self.location.origin).href : inbox;
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  const n = notificationOf(readPush(event.data));
  event.waitUntil(self.registration.showNotification(n.title, n.options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = targetOf(event.notification.data?.path);
  // Checked once more where it is used: never a window on another origin
  if (new URL(url).origin !== self.location.origin) return;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((tabs) => {
      for (const tab of tabs) {
        if (new URL(tab.url).origin === self.location.origin && "focus" in tab) {
          return tab
            .focus()
            .then((focused) => (focused.navigate ? focused.navigate(url) : focused));
        }
      }
      return self.clients.openWindow(url);
    }),
  );
});
