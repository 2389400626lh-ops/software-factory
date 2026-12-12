import { validRunId } from "@agentrail/context";
import { z } from "zod";
import { DEFAULT_TOOLS, TOOLS } from "./sessions.ts";

/** The coordinator and CLI accept the same run, scope names and TTL in seconds. */
export const sessionRequest = z.strictObject({
  peer: z
    .strictObject({ transport: z.enum(["https", "tailnet"]), key: z.string().min(1).max(256) })
    .optional(),
  runId: z.string().refine(validRunId),
  scopes: z.array(z.enum(TOOLS)).default([...DEFAULT_TOOLS]),
  ttlSeconds: z
    .int()
    .min(1)
    .max(8 * 60 * 60)
    .default(60 * 60),
});

export const sessionRevoke = z.strictObject({ token: z.string() });

export function canonicalMcpOrigin(value: string) {
  const url = URL.parse(value);
  if (url?.protocol !== "https:" || url.origin !== value || value.includes("*"))
    throw new Error("expected canonical Factory MCP HTTPS origin");
  return value;
}
export function sessionResponseFor(expectedOrigins: readonly string[]) {
  const origins = new Set(expectedOrigins.map(canonicalMcpOrigin));
  return z.object({
    url: z.string().refine((value) => {
      const url = URL.parse(value);
      return (
        !!url &&
        value === `${url.origin}/mcp` &&
        ((url.protocol === "http:" && url.hostname === "127.0.0.1") || origins.has(url.origin))
      );
    }),
    token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    expiresAt: z.iso.datetime(),
  });
}
export const sessionResponse = sessionResponseFor([]);
