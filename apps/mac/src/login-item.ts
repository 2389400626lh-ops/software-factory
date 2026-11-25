/**
 * Launch at login: what to do given the `launchAtLogin` setting and what macOS reports.
 *
 * The native side (shell/src/bun/login-item.ts) is SMAppService's `mainAppService` through
 * bun:ffi. macOS only registers a signed app (and ties the login item to its signature), so this
 * path stays off by default and is UNTESTED until the app is signed with the owner's Developer
 * ID (ADR-0010, condition 3). The setting is `"launchAtLogin": true` in settings.json.
 */

/** SMAppServiceStatus. */
export type LoginItemStatus = "not-registered" | "enabled" | "requires-approval" | "not-found";

export function loginItemStatus(raw: number): LoginItemStatus {
  switch (raw) {
    case 1:
      return "enabled";
    case 2:
      return "requires-approval";
    case 3:
      return "not-found";
    default:
      return "not-registered";
  }
}

export interface LoginItemApi {
  status(): LoginItemStatus;
  /** `undefined` on success, else why not. */
  register(): string | undefined;
  unregister(): string | undefined;
}

export type LoginItemOutcome =
  | { action: "none"; status: LoginItemStatus }
  | { action: "registered" | "unregistered"; status: LoginItemStatus }
  | { action: "failed"; status: LoginItemStatus; error: string };

/**
 * Brings the login item in line with the setting. "requires-approval" counts as registered:
 * the owner has to allow it in System Settings → General → Login Items, which the app can't do.
 */
export function reconcileLoginItem(wanted: boolean, api: LoginItemApi): LoginItemOutcome {
  const status = api.status();
  const registered = status === "enabled" || status === "requires-approval";
  if (wanted === registered) return { action: "none", status };
  const error = wanted ? api.register() : api.unregister();
  if (error !== undefined) return { action: "failed", status: api.status(), error };
  return { action: wanted ? "registered" : "unregistered", status: api.status() };
}
