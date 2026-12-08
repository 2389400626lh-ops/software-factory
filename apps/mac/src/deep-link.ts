/**
 * Deep links into the app: `agentrail://runs/<run id>` opens that run's page in the window.
 *
 * Why `agentrail`: a URL scheme is first come, first served on macOS (LaunchServices picks one
 * of the apps that claim it), so a generic word such as `factory` could route our links, run
 * ids included, to someone else's app. `agentrail` is this project's namespace (the
 * `@agentrail/*` packages, the `co.agentrail.*` bundle ids), short and lowercase as RFC 3986 asks.
 *
 * A runner link requires confirmation in the app before it can enroll or install a service.
 */

export const URL_SCHEME = "agentrail";

/** The run id pattern from schemas/v1beta1/common.schema.json (RunId). */
const RUN_ID = /^r_[A-Za-z0-9]{1,40}$/;
const WORKSPACE_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** The run detail tabs apps/web knows (`/runs/$runId?tab=`). */
const TABS = new Set([
  "decision",
  "fanout",
  "artifact",
  "gates",
  "approvals",
  "timeline",
  "trace",
  "sandbox",
]);

export type DeepLink =
  | { kind: "inbox"; path: "/" }
  | { kind: "run"; runId: string; workspaceId?: string; path: string }
  | { kind: "connect-runner"; origin: string; token: string };

function runnerOrigin(value: string | null): string | undefined {
  // Check the raw form before URL can remove dot segments or normalize a backslash.
  if (!value || !/^https?:\/\/(?:[a-z\d.-]+|\[[a-f\d:.]+\])(?::\d+)?\/?$/i.test(value)) return;
  const url = URL.parse(value);
  if (!url) return;
  if (
    url.protocol === "http:" &&
    !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/?$/i.test(value)
  )
    return;
  return url.origin;
}

/** Parses a navigation or enrollment link in the current app's scheme. */
export function parseDeepLink(link: string, scheme: string = URL_SCHEME): DeepLink | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol !== `${scheme}:`) return null;
  if (url.hostname === "connect-runner") {
    if (
      !link.startsWith(`${scheme}://connect-runner?`) ||
      /[#\s]/.test(link) ||
      url.searchParams.size !== 2
    )
      return null;
    const origin = runnerOrigin(url.searchParams.get("url"));
    const token = url.searchParams.get("token");
    return origin && token && /^sfe_[A-Za-z0-9_-]{20,128}$/.test(token)
      ? { kind: "connect-runner", origin, token }
      : null;
  }
  // `agentrail://runs/r_1` puts "runs" in the host; `agentrail:///runs/r_1` and
  // `agentrail:runs/r_1` put it in the path. Accept all three.
  let segments: string[];
  try {
    segments = [url.host, ...url.pathname.split("/")].map(decodeURIComponent).filter(Boolean);
  } catch {
    return null;
  }
  if (segments.length === 0 || (segments.length === 1 && segments[0] === "inbox"))
    return { kind: "inbox", path: "/" };
  if (segments.length === 4 && segments[0] === "workspaces" && segments[2] === "runs") {
    const workspaceId = segments[1] as string;
    const runId = segments[3] as string;
    if (!WORKSPACE_ID.test(workspaceId) || !RUN_ID.test(runId)) return null;
    const tab = url.searchParams.get("tab");
    const query = tab && TABS.has(tab) ? `?tab=${tab}` : "";
    return {
      kind: "run",
      runId,
      workspaceId,
      path: `/web/workspaces/${workspaceId}/runs/${runId}${query}`,
    };
  }
  if (segments.length !== 2 || segments[0] !== "runs") return null;
  const runId = segments[1] as string;
  if (!RUN_ID.test(runId)) return null;
  const tab = url.searchParams.get("tab");
  const path = `/runs/${runId}${tab && TABS.has(tab) ? `?tab=${tab}` : ""}`;
  return { kind: "run", runId, path };
}

export async function dispatchDeepLink(
  url: string,
  scheme: string,
  handlers: {
    openPath: (path: string) => void;
    confirmRunner: (origin: string) => Promise<boolean>;
    enrollRunner: (origin: string, token: string) => Promise<void>;
  },
): Promise<void> {
  const link = parseDeepLink(url, scheme);
  if (!link) return;
  if (link.kind === "connect-runner") {
    if (await handlers.confirmRunner(link.origin))
      await handlers.enrollRunner(link.origin, link.token);
  } else {
    handlers.openPath(link.path);
  }
}

/** The deep link for a run, for notifications and "copy link". */
export function runLink(runId: string, scheme: string = URL_SCHEME): string {
  if (!RUN_ID.test(runId)) throw new Error(`not a run id: ${runId}`);
  return `${scheme}://runs/${runId}`;
}
