import { validate } from "@agentrail/contracts";
import { composeDomains, engine } from "@agentrail/core";
import { vi } from "vitest";
import { runDomain } from "../src/domain.ts";
import type { WorkflowEngine } from "../src/engine.ts";

/** Exercise the real transaction, receipts and replay on the implementation branch.
 * P3-27 supplies the shared payload schemas. This fixture tests envelope admission only
 * for those new events; all existing events still go through the production catalog. */
export function stagedReviewCatalog(w: WorkflowEngine) {
  const domain = runDomain(w.deps);
  const accepts = domain.accepts;
  domain.accepts = (e) => {
    if (
      e.type === "approval.independence_lost" ||
      e.type.startsWith("review.") ||
      e.type.startsWith("session.control_") ||
      e.type.startsWith("session.command_") ||
      (e.type === "artifact.recorded" && e.typeVersion === 2) ||
      (e.type.startsWith("preview.") && (e.payload as { review?: unknown }).review)
    )
      return validate("EventEnvelope", e).ok;
    return accepts(e);
  };
  const d = w.options.directory;
  const writer = engine(
    w.options.store,
    w.options.node,
    composeDomains([
      { prefix: "", domain },
      ...(d ? [{ prefix: d.prefix ?? "directory", domain: d.domain }] : []),
    ]),
    w.clock,
    w.options.core,
  );
  const original = w.handle.bind(w);
  vi.spyOn(w, "handle").mockImplementation(async (cmd, f, req) => {
    const type = (cmd.body as { type: string }).type;
    if (!["control", "review", "action"].includes(type)) return original(cmd, f, req);
    await w.prepare(cmd.stream.slice("run:".length));
    return writer.handle(cmd);
  });
}
