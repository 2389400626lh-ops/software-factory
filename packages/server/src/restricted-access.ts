import type { EventEnvelope, Sha256 } from "@agentrail/contracts";
import { hashBytes } from "@agentrail/workflow";

export type ReaderGrant = { read: boolean; restricted: boolean; project?: string };
export function mayReadContent(
  grant: ReaderGrant,
  sensitivity: "normal" | "restricted",
  project?: string,
) {
  return (
    grant.read &&
    (sensitivity === "normal" ||
      (grant.restricted && (project === undefined || project === grant.project)))
  );
}
export function mayReadSession(
  grant: ReaderGrant,
  classification: "normal" | "restricted" | undefined,
) {
  return classification !== undefined && mayReadContent(grant, classification);
}

/** Derivations carry their source classification through the call boundary. */
export function outboundContent<T>(
  value: T,
  inputs: readonly ("normal" | "restricted" | "unknown")[],
) {
  return inputs.every((k) => k === "normal") ? value : undefined;
}

export function restrictedEventVisible(
  event: EventEnvelope,
  grant: ReaderGrant,
  classified: (e: EventEnvelope) => "normal" | "restricted" | "unknown",
) {
  if (!grant.read) return false;
  if (grant.restricted) return true;
  if (
    event.typeVersion === 2 &&
    (event.type.startsWith("context.record_") || event.type === "artifact.recorded")
  )
    return false;
  if (
    event.type === "artifact.recorded" &&
    (event.payload as { manifest?: { sensitivity?: string } })?.manifest?.sensitivity !== "normal"
  )
    return false;
  return classified(event) === "normal";
}

type Availability =
  | { state: "missing" | "lapsed" | "live" }
  | { state: "tombstoned"; tombstone: unknown };
/** resolve must use the current directory, classification and reference ledger.
 * Check twice, including on HEAD and cached responses. */
export async function restrictedBlobResponse(
  hash: Sha256,
  method: "HEAD" | "GET",
  resolve: (hash: Sha256) => Promise<Availability>,
  fetch: (hash: Sha256) => Promise<{ content: Uint8Array; mediaType: string } | null>,
) {
  const error = (state: Availability) => {
    if (state.state === "live") return;
    const expired = state.state === "tombstoned";
    return new Response(
      method === "HEAD"
        ? null
        : JSON.stringify({
            ok: false,
            error: expired
              ? { code: "artifact_tombstoned", tombstone: state.tombstone }
              : { code: "not_found" },
          }),
      {
        status: expired ? 410 : 404,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      },
    );
  };
  const denied = error(await resolve(hash));
  if (denied) return denied;
  const bytes = await fetch(hash);
  const revoked = error(await resolve(hash));
  if (revoked) return revoked;
  if (!bytes || hashBytes(bytes.content) !== hash) return new Response(null, { status: 503 });
  return new Response(method === "HEAD" ? null : new Uint8Array(bytes.content), {
    headers: {
      "content-length": String(bytes.content.length),
      "content-type": bytes.mediaType,
      "cache-control": "no-store",
    },
  });
}

/** Wrap the session ring before SSE framing, so a revoked grant cannot drain
 * pending transcript output. Check the current attempt classification every time. */
export async function restrictedSession<T>(
  authorize: () => Promise<boolean>,
  open: () => ReadableStream<T> | undefined,
) {
  if (!(await authorize())) return;
  const source = open();
  if (!source) return;
  const reader = source.getReader();
  return new ReadableStream<T>(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done || !(await authorize())) {
            controller.close();
            await reader.cancel();
            return;
          }
          controller.enqueue(value);
        } catch {
          controller.error(new Error("session unavailable"));
          await reader.cancel();
        }
      },
      cancel: (why) => reader.cancel(why),
    },
    { highWaterMark: 0 },
  );
}

/** An agent or MCP pack consumer needs an authenticated project binding even
 * for content with team routing scope. The owner is resolved on the coordinator. */
export function mayReadProjectContent(
  grant: ReaderGrant,
  sensitivity: "normal" | "restricted",
  ownerProject: string | undefined,
) {
  if (sensitivity === "restricted" && (!ownerProject || grant.project !== ownerProject))
    return false;
  return mayReadContent(grant, sensitivity, ownerProject);
}

/** Resolve within the caller's directory scope and recheck after the store read. */
export async function resolveEscalationRef(
  ref: string,
  rights: () => Promise<ReaderGrant>,
  lookup: (ref: string) => Promise<{ runId: string; approvalId: string } | undefined>,
) {
  if (!/^sha256:[0-9a-f]{64}$/.test(ref) || !mayReadContent(await rights(), "restricted")) return;
  const target = await lookup(ref);
  return mayReadContent(await rights(), "restricted") ? target : undefined;
}
