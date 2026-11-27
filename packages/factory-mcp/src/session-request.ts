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

export const sessionRevoke = z.strictObject({ token: z.string() });

/** Only a canonical coordinator loopback URL and timestamp may go into the client handoff. */
export const sessionResponse = z.object({
  url: z.string().refine((value) => {
    const url = URL.parse(value);
    return (
      url?.protocol === "http:" && url.hostname === "127.0.0.1" && value === `${url.origin}/mcp`
    );
  }),
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  expiresAt: z.iso.datetime(),
});
