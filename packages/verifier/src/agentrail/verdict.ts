import type { GateOutcome } from "@agentrail/gates";
import type { Verdict } from "./schemas.ts";

const faults = new Map([
  ["product_bug", "Product error"],
  ["product_docs", "Documentation issue"],
  ["missing_surface", "Missing product surface"],
  ["access_blocked", "Access blocked"],
  ["human_only_wall", "Human assistance required"],
  ["agent_mistake", "Agent mistake"],
  ["stale_credential", "Expired test credential"],
]);

// Only expose known categories. Agent-authored text may include secrets or instructions.
export function summarize(v: Verdict, alternate: boolean): GateOutcome {
  if (v.state === "failed" || v.judgingStatus === "failed")
    return { result: "error", summary: "Agentrail could not judge the execution." };
  if (
    v.state !== "judged" ||
    v.judgingStatus !== "judged" ||
    v.runValidity !== "valid" ||
    v.recordComplete !== true ||
    v.recordObservability !== "complete" ||
    v.askType !== "job" ||
    !v.conclusion
  )
    return {
      result: "inconclusive",
      summary: "No complete, valid job verdict. Review the execution.",
    };
  const { kind, tone } = v.conclusion;
  if (tone === "positive") {
    if (kind === "done_expected_route" || kind === "used_the_product")
      return { result: "pass", summary: "The agent completed the job." };
    if (kind === "done_other_route")
      return {
        result: alternate ? "pass" : "inconclusive",
        summary: "The agent completed the job by another route.",
      };
  }
  if (
    tone === "negative" &&
    ["didnt_get_there", "not_reached", "not_reached_other"].includes(kind)
  ) {
    const errors = v.sections
      .filter((s) => s.state === "judged" && ["first_error", "product_error"].includes(s.kind))
      .flatMap((s) => s.items);
    if (errors.some((e) => e.faultClass === "stale_credential"))
      return {
        result: "inconclusive",
        summary: "Refresh the Agentrail test credential and rerun.",
      };
    const first = errors.find((e) => e.faultClass && faults.has(e.faultClass));
    const fault = first?.faultClass && faults.get(first.faultClass);
    const status = first?.value.match(/\bHTTP\s+([45]\d\d)\b/i)?.[1];
    const message = fault
      ? `${fault}${status ? ` (HTTP ${status})` : ""}.`
      : "Review the execution to see where the agent stopped.";
    return {
      result: "fail",
      summary: "The agent could not complete the job.",
      findings: [{ severity: "medium", message }],
    };
  }
  return {
    result: "inconclusive",
    summary: "The verdict does not establish autonomous job completion.",
  };
}
