/**
 * Screens that need something API v0 doesn't serve yet (ledger, work items, workflows, review
 * queue, runners, connections) say so plainly instead of showing demo data as if it were real.
 */
import { Link } from "@tanstack/react-router";
import { EmptyState } from "@/components/ui/empty-state";
import type { Capabilities } from "@/data/client";
import { useFactory } from "@/data/react";

type Need = keyof Pick<Capabilities, "catalog" | "ledger">;

export function NotAvailableYet({ title, text }: { title: string; text: string }) {
  return (
    <div className="sf-page">
      <EmptyState
        title={`${title}: not available yet`}
        text={text}
        action={<Link to="/runs">See the runs</Link>}
        tall
      />
    </div>
  );
}

const WHY: Record<Need, string> = {
  ledger:
    "Insights read the run ledger, which arrives with API v0's ledger route (Milestone 1a, Wave 2).",
  catalog:
    "API v0 serves runs, their gates and events only. This screen arrives with Milestone 1b.",
};

export function gated(Screen: () => React.ReactNode, need: Need, title: string) {
  return function GatedScreen() {
    const { client } = useFactory();
    if (!client.capabilities[need]) return <NotAvailableYet title={title} text={WHY[need]} />;
    return <Screen />;
  };
}
