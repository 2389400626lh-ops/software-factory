import { existsSync } from "node:fs";
import { join } from "node:path";

export function resolveDefaultStorePath(stateDir: string) {
  const factory = join(stateDir, "factory.sqlite"),
    replica = join(stateDir, "replica.sqlite");
  return existsSync(factory) || !existsSync(replica) ? factory : replica;
}
