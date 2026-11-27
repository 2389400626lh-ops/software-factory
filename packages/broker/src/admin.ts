import { errors, type JWTPayload, jwtVerify, SignJWT } from "jose";
import type { ReplayCache } from "./client-auth.ts";
import { type KeyResolver, SIGNING_ALG, type SigningKey } from "./keys.ts";
import { type BrokerLease, leaseCap, validLeaseId } from "./lease.ts";
import { err, ok, type Result } from "./result.ts";
import { type AllowedServer, isAbsoluteUri, isScopeToken } from "./run-token.ts";

/** Signed run and lease lifecycle commands from the coordinator to the broker. */
export type AdminCommand =
  | {
      readonly cmd: "run.start";
      readonly run: {
        readonly id: string;
        /** The `jti` of the run token being activated. */
        readonly jti: string;
        /** That token's `exp`, epoch seconds. */
        readonly exp: number;
        readonly lease?: BrokerLease;
        /** The run's default grant subject: `bot:<team>`. */
        readonly actor: string;
        /**
         * The upstream connections the run needs, each with the scopes its
         * profile uses there. Checked against the stored grants before the run
         * starts (preflight).
         */
        readonly resources: readonly RequiredConnection[];
      };
    }
  | {
      readonly cmd: "lease.revoke";
      readonly run: { readonly id: string; readonly leaseId: BrokerLease["id"] };
    }
  | {
      readonly cmd: "lease.renew";
      readonly run: { readonly id: string; readonly leaseId: string; readonly expiresAt: number };
    }
  | { readonly cmd: "lease.revoke_by_token"; readonly tokenId: string }
  | { readonly cmd: "run.end"; readonly run: { readonly id: string } };

/** One upstream server a run needs, and the scopes it needs there. */
export interface RequiredConnection {
  /** The upstream MCP server's canonical URI. */
  readonly resource: string;
  readonly scopes: readonly string[];
  /** The grant to check for this resource. Absent means the run's actor. */
  readonly subject?: string;
}

/** What a run token's `allowed` claim needs connected: the `resources` of its `run.start`. */
export function requiredConnections(
  allowed: Readonly<Record<string, AllowedServer>>,
): RequiredConnection[] {
  return Object.values(allowed).map((server) => ({
    resource: server.resource,
    scopes: [...server.scopes],
    ...(server.subject !== undefined && { subject: server.subject }),
  }));
}

export const ADMIN_COMMAND_TYP = "broker-admin+jwt";
const MAX_COMMAND_LIFETIME_SECONDS = 120;

export function adminAudience(brokerIssuer: string): string {
  return `${brokerIssuer}/admin`;
}

export interface SignAdminCommandInput {
  /** The coordinator's issuer: the same one that signs run tokens. */
  readonly issuer: string;
  readonly brokerIssuer: string;
  readonly command: AdminCommand;
  /** Epoch seconds. Defaults to the wall clock. */
  readonly now?: number;
}

export function signAdminCommand(key: SigningKey, input: SignAdminCommandInput): Promise<string> {
  const now = input.now ?? Math.floor(Date.now() / 1000);
  return new SignJWT({ ...input.command, jti: crypto.randomUUID() } as unknown as JWTPayload)
    .setProtectedHeader({ alg: SIGNING_ALG, kid: key.kid, typ: ADMIN_COMMAND_TYP })
    .setIssuer(input.issuer)
    .setSubject("coordinator")
    .setAudience(adminAudience(input.brokerIssuer))
    .setIssuedAt(now)
    .setNotBefore(now)
    .setExpirationTime(now + 60)
    .sign(key.privateKey);
}

export interface VerifyAdminCommandOptions {
  readonly issuer: string;
  readonly brokerIssuer: string;
  readonly keys: KeyResolver;
  readonly replay: ReplayCache;
  /** Epoch seconds. */
  readonly now: number;
}

export async function verifyAdminCommand(
  token: string,
  options: VerifyAdminCommandOptions,
): Promise<Result<AdminCommand, string>> {
  let payload: JWTPayload;
  try {
    const verified = await jwtVerify(token, options.keys, {
      algorithms: [SIGNING_ALG],
      typ: ADMIN_COMMAND_TYP,
      issuer: options.issuer,
      subject: "coordinator",
      audience: adminAudience(options.brokerIssuer),
      currentDate: new Date(options.now * 1000),
      clockTolerance: 5,
      requiredClaims: ["iss", "sub", "aud", "exp", "jti"],
    });
    payload = verified.payload;
  } catch (cause) {
    return err(cause instanceof errors.JOSEError ? cause.code : "verification failed");
  }
  if (typeof payload.aud !== "string") return err("aud must be a single string");
  const exp = payload.exp as number;
  if (exp - options.now > MAX_COMMAND_LIFETIME_SECONDS) return err("command lives too long");
  const jti = payload.jti;
  if (typeof jti !== "string" || jti.length === 0 || jti.length > 256) return err("no usable jti");
  const command = parseCommand(payload);
  if (command === undefined) return err("malformed command");
  // Claim the jti last, so a malformed command cannot burn a legitimate one.
  if (!options.replay.claim(`admin\n${jti}`, exp + 5, options.now)) return err("command replayed");
  return ok(command);
}

function parseCommand(payload: JWTPayload): AdminCommand | undefined {
  if (
    payload.cmd === "lease.revoke_by_token" &&
    typeof payload.tokenId === "string" &&
    payload.tokenId.length > 0
  )
    return { cmd: "lease.revoke_by_token", tokenId: payload.tokenId };
  const run = payload.run;
  if (typeof run !== "object" || run === null) return undefined;
  const fields = run as Record<string, unknown>;
  if (typeof fields.id !== "string" || fields.id === "") return undefined;
  if (payload.cmd === "run.end") return { cmd: "run.end", run: { id: fields.id } };
  if (payload.cmd === "lease.revoke" && validLeaseId(fields.leaseId))
    return { cmd: "lease.revoke", run: { id: fields.id, leaseId: fields.leaseId } };
  if (
    payload.cmd === "lease.renew" &&
    validLeaseId(fields.leaseId) &&
    typeof fields.expiresAt === "number" &&
    Number.isSafeInteger(fields.expiresAt)
  )
    return {
      cmd: "lease.renew",
      run: { id: fields.id, leaseId: fields.leaseId, expiresAt: fields.expiresAt },
    };
  if (payload.cmd !== "run.start") return undefined;
  const { jti, exp, actor, resources } = fields;
  if (typeof jti !== "string" || jti === "") return undefined;
  if (typeof exp !== "number" || !Number.isSafeInteger(exp)) return undefined;
  if (typeof actor !== "string" || actor === "") return undefined;
  if (!Array.isArray(resources)) return undefined;
  const required: RequiredConnection[] = [];
  for (const entry of resources) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const { resource, scopes, subject } = entry as Record<string, unknown>;
    if (!isAbsoluteUri(resource)) return undefined;
    if (!Array.isArray(scopes) || !scopes.every(isScopeToken)) return undefined;
    if (subject !== undefined && (typeof subject !== "string" || subject === "")) return undefined;
    required.push({ resource, scopes, ...(subject !== undefined && { subject }) });
  }
  let lease: BrokerLease | undefined;
  if (fields.lease !== undefined) {
    if (!fields.lease || typeof fields.lease !== "object") return undefined;
    const { id, startedAt, expiresAt, timeLimitSeconds } = fields.lease as Record<string, unknown>;
    if (
      !validLeaseId(id) ||
      typeof expiresAt !== "number" ||
      typeof startedAt !== "number" ||
      (timeLimitSeconds !== undefined && typeof timeLimitSeconds !== "number")
    )
      return undefined;
    lease = {
      id,
      startedAt,
      expiresAt,
      ...(timeLimitSeconds !== undefined && { timeLimitSeconds }),
    };
    try {
      if (exp > leaseCap(lease)) return undefined;
    } catch {
      return undefined;
    }
  }
  return {
    cmd: "run.start",
    run: { id: fields.id, jti, exp, actor, resources: required, ...(lease && { lease }) },
  };
}
