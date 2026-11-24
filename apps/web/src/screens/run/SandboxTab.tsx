/** Sandbox: which runner and lease the run holds; take control or release (thin). */

import { Section } from "@/components/bits";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toaster";
import { useFactory } from "@/data/react";
import type { RunDetail } from "@/model/types";

export function SandboxTab({ run }: { run: RunDetail }) {
  const { client } = useFactory();
  const can = client.capabilities.actions;
  const sb = run.sandbox;
  if (!sb) return <p className="sf-muted">No sandbox has been leased for this run.</p>;
  const act = async (kind: "take_over" | "resume") => {
    const r = await client.act(run.id, { kind });
    if (r.ok)
      toast.success(
        kind === "take_over" ? "You hold the sandbox and the branch" : "Released back to the agent",
      );
    else toast.error(r.error);
  };
  return (
    <Section title="Sandbox">
      <dl className="sf-kv">
        <dt>Runner</dt>
        <dd>{sb.runner}</dd>
        <dt>Pool</dt>
        <dd>{sb.pool}</dd>
        <dt>Lease</dt>
        <dd>{sb.lease}</dd>
        <dt>Held by</dt>
        <dd>{run.state === "paused" ? "you" : sb.heldBy}</dd>
      </dl>
      <p className="sf-muted">
        Sandboxes hold no credentials. Your pushes from a taken-over sandbox go through the same
        gates.
      </p>
      <div className="sf-row-actions">
        <Button
          variant="secondary"
          onClick={() => act("take_over")}
          disabled={!can.has("take_over") || run.state === "applying" || run.state === "paused"}
        >
          Take control
        </Button>
        <Button
          variant="ghost"
          onClick={() => act("resume")}
          disabled={!can.has("resume") || run.state !== "paused"}
        >
          Release
        </Button>
      </div>
    </Section>
  );
}
