import { errors, type JWTPayload, jwtVerify, SignJWT } from "jose";
import type { ReplayCache } from "./client-auth.ts";
import { type KeyResolver, SIGNING_ALG, type SigningKey } from "./keys.ts";
import { err, ok, type Result } from "./result.ts";
import { type AllowedServer, isAbsoluteUri, isScopeToken } from "./run-token.ts";

/**
 * Run lifecycle commands from the coordinator to the broker.
 *
 * A command is a short-lived JWT signed with the coordinator's key, so the
 * broker needs no shared secret: it already trusts that key for run tokens.
 * `typ` and `aud` differ from a run token's, so neither can stand in for the
 * other.
 */
export type AdminCommand =
  | {
      readonly cmd: "run.start";
      readonly run: {
        readonly id: string;
        /** The `jti` of the run token being activated. */
        readonly jti: string;
        /** That token's `exp`, epoch seconds. */
        readonly exp: number;
        /** The subject whose connections the run uses: `bot:<team>`. */
        readonly actor: string;
        /**
         * The upstream connections the run needs, each with the scopes its
         * profile uses there. Checked against the stored grants before the run
         * starts (preflight).
         */
        readonly resources: readonly RequiredConnection[];
      };
    }
  | { readonly cmd: "run.end"; readonly run: { readonly id: string } };

/** One upstream server a run needs, and the scopes it needs there. */
export interface RequiredConnection {
  /** The upstream MCP server's canonical URI. */
  readonly resource: string;
  readonly scopes: readonly string[];
}

/** What a run token's `allowed` claim needs connected: the `resources` of its `run.start`. */
export function requiredConnections(
  allowed: Readonly<Record<string, AllowedServer>>,
): RequiredConnection[] {
  return Object.values(allowed).map((server) => ({
    resource: server.resource,
    scopes: [...server.scopes],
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
  const run = payload.run;
  if (typeof run !== "object" || run === null) return undefined;
  const fields = run as Record<string, unknown>;
  if (typeof fields.id !== "string" || fields.id === "") return undefined;
  if (payload.cmd === "run.end") return { cmd: "run.end", run: { id: fields.id } };
  if (payload.cmd !== "run.start") return undefined;
  const { jti, exp, actor, resources } = fields;
  if (typeof jti !== "string" || jti === "") return undefined;
  if (typeof exp !== "number" || !Number.isSafeInteger(exp)) return undefined;
  if (typeof actor !== "string" || actor === "") return undefined;
  if (!Array.isArray(resources)) return undefined;
  const required: RequiredConnection[] = [];
  for (const entry of resources) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const { resource, scopes } = entry as Record<string, unknown>;
    if (!isAbsoluteUri(resource)) return undefined;
    if (!Array.isArray(scopes) || !scopes.every(isScopeToken)) return undefined;
    required.push({ resource, scopes });
  }
  return { cmd: "run.start", run: { id: fields.id, jti, exp, actor, resources: required } };
}
