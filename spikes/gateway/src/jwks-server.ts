/**
 * Publishes the coordinator's public keys. This is the only part of the
 * coordinator that is a network service in the spike: minting run tokens is
 * done by `coordinator.ts`, which is a library and a script, not an endpoint.
 */
import { readFile } from "node:fs/promises";
import { assertPublicOnly, serve } from "@agentrail/broker";
import type { JSONWebKeySet } from "jose";
import { env, log, PORTS } from "./config.ts";

const file = env("COORDINATOR_JWKS_FILE");

await serve(
  async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/healthz") return Response.json({ status: "ok" });
    if (request.method === "GET" && pathname === "/.well-known/jwks.json") {
      // Read on every request, so a re-run of setup is picked up without a restart.
      const jwks = JSON.parse(await readFile(file, "utf8")) as JSONWebKeySet;
      assertPublicOnly(jwks);
      return Response.json(jwks, { headers: { "cache-control": "no-store" } });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  },
  { port: PORTS.coordinator, host: env("BIND_HOST", "0.0.0.0") },
);
log("coordinator-jwks", "listening", { port: PORTS.coordinator });
