import { useNavigate } from "@tanstack/react-router";
import { RunningNow, type RunningTask } from "@/components/ui/running-now";
import { toast } from "@/components/ui/toaster";
import { useFactory, useMe, useRuns } from "@/data/react";
import type { RunSummary } from "@/model/types";

const RUNNING = new Set([
  "provisioning",
  "running",
  "verifying",
  "applying",
  "verifying_live",
  "rolling_back",
]);

function taskOf(r: RunSummary, me: string): RunningTask | null {
  const done = r.stages.filter((s) => s.state === "done" || s.state === "skipped").length;
  const current = r.stages.find((s) => s.state === "running" || s.state === "waiting");
  const base = { id: r.id, title: r.title, done, total: r.stages.length };
  if (RUNNING.has(r.state)) {
    return {
      ...base,
      state: "running",
      step: current ? `${current.id}${current.note ? ` · ${current.note}` : ""}` : r.state,
    };
  }
  if (r.state === "paused") return { ...base, state: "paused", step: "paused: sandbox released" };
  const mine = r.eligibleApproverIds?.includes(me) || r.requesterId === me;
  if (
    (r.state === "awaiting_approval" || r.state === "awaiting_input") &&
    mine &&
    r.requesterId !== me
  ) {
    return { ...base, state: "needs-you", step: "waiting for your approval" };
  }
  if (r.state === "awaiting_input" && r.requesterId === me) {
    return { ...base, state: "needs-you", step: "asked you a question" };
  }
  return null;
}

/** The running-now pill: runs in flight and the ones waiting on you. */
export function RunningPill() {
  const runs = useRuns();
  const me = useMe();
  const navigate = useNavigate();
  const { client } = useFactory();
  const can = client.capabilities.actions;
  const tasks = (runs.data ?? [])
    .map((r) => taskOf(r, me.id))
    .filter((t): t is RunningTask => t !== null)
    .sort((a, b) => (a.state === "needs-you" ? -1 : 0) - (b.state === "needs-you" ? -1 : 0));
  return (
    <RunningNow
      tasks={tasks}
      onOpen={(id) => navigate({ to: "/runs/$runId", params: { runId: id } })}
      onOpenAll={() => navigate({ to: "/runs" })}
      onPause={async (id) => {
        if (!can.has("pause")) return toast.info("Pausing a run isn't available yet in API v0");
        const r = await client.act(id, { kind: "pause" });
        if (!r.ok) toast.error(r.error);
      }}
      onResume={async (id) => {
        if (!can.has("resume")) return toast.info("Resuming a run isn't available yet in API v0");
        const r = await client.act(id, { kind: "resume" });
        if (!r.ok) toast.error(r.error);
      }}
      labels={{ title: "Running now", openAll: "Open runs" }}
    />
  );
}
