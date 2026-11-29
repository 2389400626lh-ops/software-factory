import type { SourceLog } from "./contract.ts";
import { type CoreLog, type SourceLogOptions, sourceLog } from "./source.ts";

/** The original page cutter with read admission for every authority-bearing lifecycle state. */
export function promotionSourceLog(
  core: CoreLog,
  node: string,
  options: SourceLogOptions = {},
  handoff?: SourceLog["handoff"],
) {
  const reads = sourceLog(
    {
      ...core,
      authority: async () => {
        const s = await core.authority();
        return s.state === "replica" ? s : { state: "coordinator", authority: s.authority };
      },
    },
    node,
    options,
  );
  return { ...reads, authority: () => core.authority(), ...(handoff ? { handoff } : {}) };
}
