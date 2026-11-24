import { readFileSync, writeFileSync } from "node:fs";
import { terminals } from "../src/state.ts";
import { transitions } from "../src/transitions.ts";

const path = new URL("../README.md", import.meta.url);
export function diagram() {
  const edges = new Map<string, string[]>();
  for (const [label, edge] of Object.entries(transitions)) {
    for (const [from, destinations] of Object.entries(edge))
      for (const to of destinations) {
        const key = `    ${from === "initial" ? "[*]" : from} --> ${to}`;
        edges.set(key, [...(edges.get(key) ?? []), label]);
      }
  }
  return [
    "<!-- diagram:start -->",
    "```mermaid",
    "stateDiagram-v2",
    ...Array.from(edges, ([key, labels]) => `${key}: ${labels.join(", ")}`),
    ...terminals.map((s) => `    ${s} --> [*]`),
    "```",
    "<!-- diagram:end -->",
  ].join("\n");
}
if (import.meta.main) {
  const original = readFileSync(path, "utf8");
  const updated = original.replace(/<!-- diagram:start -->.*?<!-- diagram:end -->/s, () =>
    diagram(),
  );
  if (process.argv.includes("--check")) {
    if (!original.includes(diagram())) throw new Error("Regenerate the runs README diagram");
  } else writeFileSync(path, updated);
}
