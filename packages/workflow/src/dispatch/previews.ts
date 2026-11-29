import type { Identity, NodeId } from "@agentrail/contracts";
import type { Fence, Json } from "@agentrail/core";
import type {
  PreviewOpenedReport,
  PreviewViewer,
  PreviewViewerRequest,
  Result,
  WorkerRefusal,
} from "../contract.ts";
import { SYSTEM } from "../domain.ts";
import { runStream } from "../engine.ts";
import { openPreviews, parsePreviewId, previewIdOf } from "../state.ts";
import type { DispatchContext } from "./context.ts";
import { current, live, own, recordOutcome } from "./lease.ts";
import type { WorkerGrant } from "./options.ts";
import { ok, refuse, stale, unrecordedUnder } from "./refusals.ts";

/** A host name as names are compared: lower case, without the root's trailing dot. */
const hostName = (name: string) => name.trim().toLowerCase().replace(/\.$/, "");

/** A port a runner may declare for its preview (`RunnerSpec.preview.port`). */
const previewPort = (port: unknown): port is number =>
  typeof port === "number" && Number.isInteger(port) && port >= 1024 && port <= 65535;

/**
 * Where a worker says its preview is served, as the coordinator records it (ADR-0020 §3, P2-R2
 * L3). The Run detail links to it, so it must be the reporting worker's own and nothing a
 * worker could point people elsewhere with:
 *
 * - a plain origin: `http` or `https`, no credential, path or query (the factory never puts
 *   secrets in URLs people share), with a port of the preview range;
 * - **solo mode** (no team directory): `http://127.0.0.1:<port>` only, where the one-process
 *   gate listens for the owner;
 * - **team mode**: on a name the transport proved for the worker's node. With
 *   `WorkerGrant.tailnetNames`, any of them (its host name, its MagicDNS name). Without them,
 *   a worker behind the relay is known by its node id alone, its tailnet host name, so a URL
 *   on its MagicDNS name can't be checked and is refused, saying so. A worker on this
 *   machine's socket, and this process's own, have no tailnet name: no preview (ADR-0020 §3).
 *
 * `origin`: the URL as recorded: scheme, host without a trailing dot, and port.
 */
export function previewUrl(
  context: DispatchContext,
  given: unknown,
  worker: NodeId,
  grant: WorkerGrant | undefined,
  team: boolean,
): { ok: true; origin: string } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  const url = typeof given === "string" && given.length <= 2048 ? URL.parse(given) : null;
  if (
    url === null ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  )
    return no(
      "A preview's URL is a plain http or https origin, with no credential, path or query.",
    );
  const { first, last } = context.previewPorts;
  const port = url.port === "" ? Number.NaN : Number(url.port);
  if (!(port >= first && port <= last))
    return no(
      `A preview's URL names a port of the preview range, ${first} to ${last}${url.port === "" ? "" : `, not ${url.port}`}.`,
    );
  const host = hostName(url.hostname);
  if (!team) {
    if (url.protocol !== "http:" || host !== "127.0.0.1")
      return no(
        `In solo mode a preview is served on this machine only: http://127.0.0.1:${port}, not ${url.origin}.`,
      );
    return { ok: true, origin: `http://127.0.0.1:${port}` };
  }
  const proved = (grant?.tailnetNames ?? []).map(hostName).filter((n) => n !== "");
  const names = proved.length > 0 ? proved : grant?.relay ? [hostName(worker)] : [];
  if (names.length === 0)
    return no(
      `${worker} has no tailnet name at this coordinator (it isn't a worker on the tailnet), so it serves no preview.`,
    );
  if (!names.includes(host))
    return no(
      proved.length > 0
        ? `The preview's URL is on ${host}, not on ${worker}'s own tailnet name (${names.join(", ")}).`
        : `The preview's URL is on ${host}. This coordinator knows ${worker} only by its tailnet host name, ${names[0]}: its transport passed no other name, so a URL on any other, its MagicDNS name included, can't be checked.`,
    );
  return { ok: true, origin: `${url.protocol}//${host}:${port}` };
}

/**
 * Whether `identity` can be a person reaching a worker's preview gate: a tailnet user, as WhoIs
 * names the owner of a user node. A tagged node carries no user (its WhoIs login is
 * `tagged-devices`, its names are tags), so it is never one, whatever role the directory would
 * give an identity it doesn't know.
 */
export function personOnTailnet(
  identity: unknown,
): identity is Extract<Identity, { kind: "tailnet" }> {
  const i = identity as { kind?: unknown; login?: unknown; id?: unknown } | null;
  if (typeof i !== "object" || i === null || i.kind !== "tailnet") return false;
  if (typeof i.login !== "string" || i.login.trim() === "" || i.login.length > 320) return false;
  if (i.id !== undefined && (typeof i.id !== "string" || i.id === "")) return false;
  const login = i.login.trim().toLowerCase();
  return login !== "tagged-devices" && !login.startsWith("tag:");
}

/**
 * An attempt's preview port is published (ADR-0020 §4): `preview.opened`, once per
 * `pv:<leaseId>:<port>`, under the lease's fence in the transaction that records it, receipt
 * first. A second report of a preview that is open (the same one retried, or one naming
 * another URL) is answered with its id and records nothing: the first report stands.
 */
export async function previewOpened(
  context: DispatchContext,
  worker: NodeId,
  fence: Fence,
  preview: PreviewOpenedReport,
): Promise<Result<{ previewId: string }, WorkerRefusal>> {
  const { engine, grants } = context;
  const owned = await own(context, worker, fence);
  if (!owned.ok) return owned;
  const rec = owned.value;
  if (!rec)
    return refuse("stale_fence", "This coordinator granted no such lease.", {
      reason: "expired",
    });
  const { port, url } = (preview ?? {}) as { port?: unknown; url?: unknown };
  if (!previewPort(port))
    return refuse("invalid_report", "A preview names a sandbox port from 1024 to 65535.");
  // Only on the reporting worker's own name (P2-R2 L3): checked before anything is recorded,
  // against the grant its latest call proved and the mode the store is in now.
  const { directory } = await engine.runAndDirectory(rec.runId);
  const where = previewUrl(
    context,
    url,
    worker,
    grants.get(worker)?.grant,
    directory?.mode === "team",
  );
  if (!where.ok) return refuse("invalid_report", where.reason);
  const previewId = previewIdOf(rec.leaseId, port);
  const handled = await recordOutcome(
    context,
    {
      key: `preview-opened:${previewId}`,
      stream: runStream(rec.runId),
      actor: SYSTEM.scheduler,
      body: {
        type: "preview_opened",
        stage: rec.stage,
        leaseId: rec.leaseId,
        port,
        url: where.origin,
        node: worker,
      } as unknown as Json,
    },
    fence,
  );
  if (handled.ok && handled.ids.length > 0) return ok({ previewId });
  if (!handled.ok && handled.error !== "key-conflict")
    return unrecordedUnder(context, rec, handled.error, "the preview");
  // Nothing recorded now: it is open already, or it may not be opened.
  const open = openPreviews(await engine.view(rec.runId), rec.leaseId);
  if (open.some((p) => p.previewId === previewId)) return ok({ previewId });
  return refuse(
    "invalid_report",
    "That preview isn't opened: it was reported failed, or the attempt serves too many.",
  );
}

/**
 * A preview stopped before its lease ended, or never opened (ADR-0020 §4): `preview.closed`
 * with reason `failed`, once, under the lease's fence. Only a preview of the caller's own
 * lease; the close at the lease's end is the decider's, in the transaction that ends it.
 */
export async function previewClosed(
  context: DispatchContext,
  worker: NodeId,
  fence: Fence,
  closed: { previewId: string; detail?: string },
): Promise<Result<{ previewId: string }, WorkerRefusal>> {
  const owned = await own(context, worker, fence);
  if (!owned.ok) return owned;
  const rec = owned.value;
  if (!rec)
    return refuse("stale_fence", "This coordinator granted no such lease.", {
      reason: "expired",
    });
  const { previewId, detail } = (closed ?? {}) as { previewId?: unknown; detail?: unknown };
  if (
    typeof previewId !== "string" ||
    parsePreviewId(previewId)?.leaseId !== rec.leaseId ||
    (detail !== undefined && typeof detail !== "string")
  )
    return refuse("invalid_report", "A lease closes only a preview of its own.");
  const handled = await recordOutcome(
    context,
    {
      key: `preview-closed:${previewId}`,
      stream: runStream(rec.runId),
      actor: SYSTEM.scheduler,
      body: {
        type: "preview_closed",
        stage: rec.stage,
        leaseId: rec.leaseId,
        previewId,
        ...(typeof detail === "string" ? { detail: detail.slice(0, 500) } : {}),
      } as unknown as Json,
    },
    fence,
  );
  // A retry that says something else of it: it was closed once, and stays so.
  if (!handled.ok && handled.error !== "key-conflict")
    return unrecordedUnder(context, rec, handled.error, "the preview's close");
  return ok({ previewId });
}

/**
 * Whether a person may open the lease's preview (ADR-0020 §3): the worker's preview gate asks
 * once per viewer. The run and the team's directory are read in one transaction, and the
 * lease last, so the answer is never for a lease that had ended when it was given.
 */
export async function previewViewer(
  context: DispatchContext,
  worker: NodeId,
  fence: Fence,
  request: PreviewViewerRequest,
): Promise<Result<PreviewViewer, WorkerRefusal>> {
  const { engine, records } = context;
  const owned = await own(context, worker, fence);
  if (!owned.ok) return owned;
  const rec = owned.value;
  if (!rec || rec.closed || rec.handingBack) return stale(context, rec, "The lease has ended.");
  const no = (reason: string) => ok<PreviewViewer>({ allowed: false, reason });
  const { previewId, identity } = (request ?? {}) as {
    previewId?: unknown;
    identity?: unknown;
  };
  if (typeof previewId !== "string")
    return refuse("invalid_report", "A viewer check names the preview.");
  const { directory, run } = await engine.runAndDirectory(rec.runId);
  if (!current(run, rec) || !(await live(context, fence)).live)
    return stale(context, (await records.get(rec.leaseId)) ?? rec, "The lease has ended.");
  if (!openPreviews(run, rec.leaseId).some((p) => p.previewId === previewId))
    return no("That preview isn't open under this lease.");
  // Solo mode's gate serves its owner on loopback and asks nothing: no directory, no answer.
  if (directory?.mode !== "team")
    return no("This factory has no team directory, so nobody is let in over the tailnet.");
  if (!personOnTailnet(identity))
    return no("Only a person's own tailnet node opens a preview, never a tagged node.");
  const principal = directory.resolve(identity);
  if (principal.kind !== "user" || !directory.can(principal, "read"))
    return no("The directory gives that identity no role that may read this run.");
  return ok<PreviewViewer>({ allowed: true, principal });
}
