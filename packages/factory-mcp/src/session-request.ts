import { validRunId } from "@agentrail/context";
import { z } from "zod";
import { TOOLS } from "./sessions.ts";

/** The coordinator and CLI accept the same run, scope names and TTL in seconds. */
export const sessionRequest = z.strictObject({
  runId: z.string().refine(validRunId),
  scopes: z.array(z.enum(TOOLS)).default([...TOOLS]),
  ttlSeconds: z
    .int()
    .min(1)
    .max(8 * 60 * 60)
    .default(60 * 60),
});
