/**
 * Deep links into the app: `agentrail://runs/<run id>` opens that run's page in the window.
 *
 * Why `agentrail`: a URL scheme is first come, first served on macOS (LaunchServices picks one
 * of the apps that claim it), so a generic word such as `factory` could route our links, run
 * ids included, to someone else's app. `agentrail` is this project's namespace (the
 * `@agentrail/*` packages, the `co.agentrail.*` bundle ids), short and lowercase as RFC 3986 asks.
 *
 * A link only navigates. It never approves, re-runs or changes anything, so a link from an
 * untrusted page can at worst open a run page.
 */

export const URL_SCHEME = "agentrail";

/** The run id pattern from schemas/v1beta1/common.schema.json (RunId). */
const RUN_ID = /^r_[A-Za-z0-9]{1,40}$/;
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

export type DeepLink = { kind: "inbox"; path: "/" } | { kind: "run"; runId: string; path: string };

/** Parses a deep link into a path of the web app, or null when it isn't one of ours. */
export function parseDeepLink(link: string, scheme: string = URL_SCHEME): DeepLink | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol !== `${scheme}:`) return null;
  // `agentrail://runs/r_1` puts "runs" in the host; `agentrail:///runs/r_1` and
  // `agentrail:runs/r_1` put it in the path. Accept all three.
  const segments = [url.host, ...url.pathname.split("/")]
    .map((s) => decodeURIComponent(s))
    .filter((s) => s !== "");
  if (segments.length === 0 || (segments.length === 1 && segments[0] === "inbox"))
    return { kind: "inbox", path: "/" };
  if (segments.length !== 2 || segments[0] !== "runs") return null;
  const runId = segments[1] as string;
  if (!RUN_ID.test(runId)) return null;
  const tab = url.searchParams.get("tab");
  const path = `/runs/${runId}${tab && TABS.has(tab) ? `?tab=${tab}` : ""}`;
  return { kind: "run", runId, path };
}

/** The deep link for a run, for notifications and "copy link". */
export function runLink(runId: string, scheme: string = URL_SCHEME): string {
  if (!RUN_ID.test(runId)) throw new Error(`not a run id: ${runId}`);
  return `${scheme}://runs/${runId}`;
}
