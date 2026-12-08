/**
 * Which run a notification click opens.
 *
 * The click handler (shell/src/bun/notification-click.ts, a UNUserNotificationCenter delegate
 * through bun:ffi) learns only *that* a notification was clicked, not which one: Bun runs the
 * FFI callback later on the JS thread, when the response macOS passed may already be freed. So
 * the app shows one notification at a time. Before each new one it removes the ones already
 * delivered, and a click opens what the latest one is about.
 *
 * That target is also saved, because Notification Center keeps a notification after the app
 * quits: a click on it relaunches the app, and the relaunched app must still know where it
 * leads. A saved target is checked again on load (it is a file anyone running as this user can
 * edit), and it only ever navigates within the factory's web app.
 *
 * Runtime-neutral and free of the shell's APIs: the shell passes in how to show, clear, open and
 * save, so this is tested under Vitest and bun test.
 */
import { parseDeepLink, URL_SCHEME } from "./deep-link.ts";
import type { Notice } from "./present.ts";

export interface NotificationRouterOptions {
  /** Posts the notification (Electrobun's `Utils.showNotification`). */
  show(notice: Notice): void;
  /** Removes this app's delivered notifications from Notification Center. */
  clearDelivered(): void;
  /** Opens a web app path in the window. */
  open(path: string): void;
  /** Saves the click target, so a click after a relaunch still finds it. */
  save?(target: SavedTarget): void;
  /** What an earlier run of the app saved. */
  saved?: unknown;
  now?: () => number;
}

export interface SavedTarget {
  path: string;
  /** When the notification was posted (ms since the epoch). */
  at: number;
}

/** A web app path a click may open: "/" or a run page (optionally workspace-scoped). */
export function safePath(path: unknown): string | undefined {
  if (typeof path !== "string" || !path.startsWith("/")) return undefined;
  const normalized = path.startsWith("/web/workspaces/") ? path.slice("/web".length) : path;
  const link = parseDeepLink(`${URL_SCHEME}://${normalized.slice(1)}`);
  return link && link.kind !== "connect-runner" && link.path === path ? link.path : undefined;
}

function loadSaved(saved: unknown): SavedTarget | undefined {
  if (typeof saved !== "object" || saved === null) return undefined;
  const s = saved as Record<string, unknown>;
  const path = safePath(s.path);
  return path && typeof s.at === "number" && Number.isFinite(s.at) ? { path, at: s.at } : undefined;
}

export function notificationRouter(options: NotificationRouterOptions) {
  const now = options.now ?? Date.now;
  let target = loadSaved(options.saved);
  let clicks = 0;

  return {
    /** What a click would open now. */
    get target(): SavedTarget | undefined {
      return target ? { ...target } : undefined;
    },
    get clicks(): number {
      return clicks;
    },
    /** Shows `notice` as the only notification of this app. */
    post(notice: Notice) {
      const path = safePath(notice.path) ?? "/";
      options.clearDelivered();
      target = { path, at: now() };
      options.save?.(target);
      options.show(notice);
    },
    /** The delegate saw a click: opens the latest notification's page. Returns the path. */
    clicked(): string {
      clicks++;
      const path = target?.path ?? "/";
      options.open(path);
      return path;
    },
  };
}

export type NotificationRouter = ReturnType<typeof notificationRouter>;
