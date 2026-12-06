import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import type { Broker } from "./broker.ts";
import { signClientAssertion } from "./client-auth.ts";
import type { SigningKey } from "./keys.ts";
import { CLIENT_ASSERTION_TYPE, parseScope, single } from "./oauth.ts";
import {
  ConnectFailure,
  DEVICE_GRANT,
  discover,
  endpoint,
  fail,
  field,
  type Json,
  type OAuthTransport,
  object,
  type Provider,
  REDIRECT,
  request,
} from "./oauth-discovery.ts";
import { clientIdentity } from "./oauth-registration.ts";
import { err, ok, type Result } from "./result.ts";
import { secret } from "./secret.ts";
import type { UpstreamResource } from "./upstream.ts";

export type Prompt = { url: string; userCode?: string };
export interface ConnectRuntime {
  transport: OAuthTransport;
  key: SigningKey;
  clientUrl?: string;
  /** An existing private state directory on the coordinator. */
  registrationDirectory: string;
  /** Resolve the running broker configured with exactly this upstream and client identity. */
  brokerFor(upstream: UpstreamResource): Promise<Pick<Broker, "connect">>;
  prompt(instruction: Prompt): void | Promise<void>;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

async function authorizationCode(
  config: Provider,
  as: Json,
  clientId: string,
  prompt: ConnectRuntime["prompt"],
  signal: AbortSignal,
) {
  if (
    !Array.isArray(as.code_challenge_methods_supported) ||
    !as.code_challenge_methods_supported.includes("S256")
  )
    fail("Authorization server must advertise S256");
  const url = endpoint(as.authorization_endpoint, config);
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  let resolveCallback!: (value: URLSearchParams | undefined) => void;
  const callbackPromise = new Promise<URLSearchParams | undefined>((r) => {
    resolveCallback = r;
  });
  const callback = { promise: callbackPromise, resolve: resolveCallback };
  let origin = "";
  const server = createServer((req, res) => {
    const received = URL.parse(req.url ?? "/", origin);
    if (
      req.method !== "GET" ||
      `http://${req.headers.host}` !== origin ||
      received?.origin !== origin ||
      received.pathname !== new URL(REDIRECT).pathname
    ) {
      res.writeHead(404).end();
      return;
    }
    const echoed = single(received.searchParams, "state");
    if (!echoed.ok || echoed.value !== state) {
      res.writeHead(400, { "cache-control": "no-store" }).end();
      return;
    }
    // Flush the browser response before cleaning up the one-shot listener.
    res.writeHead(200, {
      "content-type": "text/plain",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      connection: "close",
    });
    res.end("Return to factory to see the connection result.", () =>
      callback.resolve(received.searchParams),
    );
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP loopback address");
  origin = `http://127.0.0.1:${address.port}`;
  const abort = () => callback.resolve(undefined);
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    const redirect = `${origin}${new URL(REDIRECT).pathname}`;
    const parameters = {
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirect,
      state,
      resource: config.resource,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      ...(config.scopes.length && { scope: config.scopes.join(" ") }),
    };
    for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value);
    await prompt({ url: url.href });
    const query = await callback.promise;
    if (!query) fail("Authorization timed out or cancelled");
    const issuer = single(query, "iss");
    const code = single(query, "code");
    if (
      !issuer.ok ||
      ((issuer.value !== undefined || as.authorization_response_iss_parameter_supported === true) &&
        issuer.value !== config.issuer)
    )
      fail("Authorization response issuer mismatch");
    if (query.has("error") || !code.ok || !code.value) fail("Authorization denied");
    return {
      grant_type: "authorization_code",
      code: code.value,
      redirect_uri: redirect,
      code_verifier: verifier,
    };
  } finally {
    signal.removeEventListener("abort", abort);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
}

function seconds(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > 2147483)
    fail("Invalid device authorization timing");
  return value;
}

async function deviceAuthorization(
  config: Provider,
  as: Json,
  rt: ConnectRuntime,
  signal: AbortSignal,
  tokenEndpoint: URL,
  post: (endpoint: URL, params: Record<string, string>) => Promise<Response>,
) {
  const now = rt.now ?? Date.now;
  const initial = await post(
    endpoint(as.device_authorization_endpoint, config),
    config.scopes.length ? { scope: config.scopes.join(" ") } : {},
  );
  if (!initial.ok) fail("Device authorization refused");
  const data = await object(initial);
  const deviceCode = field(data.device_code);
  const userCode = field(data.user_code);
  const expires = now() + 1000 * seconds(data.expires_in);
  let interval = 1000 * seconds(data.interval === undefined ? 5 : data.interval);
  await rt.prompt({ url: endpoint(data.verification_uri, config).href, userCode });
  for (;;) {
    if (now() + interval >= expires) fail("Device code expired");
    await (rt.sleep ?? ((ms, s) => delay(ms, undefined, { signal: s })))(interval, signal);
    if (now() >= expires) fail("Device code expired");
    let response: Response;
    try {
      response = await post(tokenEndpoint, { grant_type: DEVICE_GRANT, device_code: deviceCode });
    } catch (error) {
      if (signal.aborted || !(error instanceof Error) || error.name !== "TimeoutError") throw error;
      interval *= 2;
      continue;
    }
    if (response.ok) return response;
    if (response.status !== 400) fail("Device authorization refused");
    const { error } = await object(response);
    if (error === "slow_down") interval += 5000;
    else if (error !== "authorization_pending") fail("Device authorization refused");
  }
}

export async function connectOAuth(
  config: Provider,
  subject: string,
  device: boolean,
  rt: ConnectRuntime,
): Promise<Result<void, string>> {
  try {
    const signal = AbortSignal.any([
      AbortSignal.timeout(600_000),
      ...(rt.signal ? [rt.signal] : []),
    ]);
    const now = rt.now ?? Date.now;
    if (config.scopes.some((scope) => parseScope(scope)?.[0] !== scope))
      fail("Invalid configured scope");
    const as = await discover(config, rt.transport, signal);
    const tokenEndpoint = endpoint(as.token_endpoint, config);
    const revocationEndpoint =
      as.revocation_endpoint === undefined ? undefined : endpoint(as.revocation_endpoint, config);
    const clientId = await clientIdentity(
      config,
      as,
      rt.key,
      rt.clientUrl,
      rt.registrationDirectory,
      rt.transport,
      signal,
    );
    const post = async (url: URL, params: Record<string, string>, requestSignal = signal) => {
      requestSignal.throwIfAborted();
      return request(rt.transport, url, {
        signal: requestSignal,
        method: "POST",
        body: new URLSearchParams({
          ...params,
          resource: config.resource,
          client_id: clientId,
          client_assertion_type: CLIENT_ASSERTION_TYPE,
          client_assertion: await signClientAssertion(rt.key, {
            clientId,
            audience: config.issuer,
            now: Math.floor(now() / 1000),
          }),
        }),
      });
    };
    const response = device
      ? await deviceAuthorization(config, as, rt, signal, tokenEndpoint, post)
      : await post(tokenEndpoint, await authorizationCode(config, as, clientId, rt.prompt, signal));
    if (!response.ok) fail("Token exchange rejected");
    const token = await object(response);
    // Revocation has its own deadline so a cancelled flow can still clean up.
    const revoke = async (hint: "access_token" | "refresh_token") => {
      const value = token[hint];
      if (!revocationEndpoint || typeof value !== "string" || !value) return;
      try {
        const response = await post(
          revocationEndpoint,
          { token: value, token_type_hint: hint },
          AbortSignal.timeout(15_000),
        );
        await response.body?.cancel();
      } catch {
        // Best effort. Preserve the storage result even when the AS is unavailable.
      }
    };
    let stored = false;
    try {
      if (typeof token.token_type !== "string" || token.token_type.toLowerCase() !== "bearer")
        fail("Expected a bearer access token");
      field(token.access_token);
      const refreshToken = secret(field(token.refresh_token));
      const scopes =
        token.scope === undefined
          ? config.scopes
          : typeof token.scope === "string"
            ? parseScope(token.scope)
            : undefined;
      if (
        !scopes ||
        config.scopes.some((s) => !scopes.includes(s)) ||
        scopes.some((s) => !config.scopes.includes(s))
      )
        fail("Granted scope differs from the requested scope");
      const broker = await rt.brokerFor({
        resource: config.resource,
        issuer: config.issuer,
        tokenEndpoint: tokenEndpoint.href,
        clientId,
        ...(revocationEndpoint && { revocationEndpoint: revocationEndpoint.href }),
      });
      signal.throwIfAborted();
      await broker.connect(
        { issuer: config.issuer, subject, resource: config.resource },
        { refreshToken, scopes },
      );
      stored = true;
      return ok(undefined);
    } finally {
      // A flow that failed keeps nothing, so both tokens go. One that stored its grant keeps the
      // access token unrevoked: revoking it may revoke the refresh token just stored (RFC 7009
      // §2.1 allows that, and some providers do), and it lapses on its own, within the upstream's
      // access-token lifetime bound (ADR-0006). P2-R2c N1.
      if (!stored) await Promise.all([revoke("access_token"), revoke("refresh_token")]);
    }
  } catch (error) {
    return err(
      error instanceof ConnectFailure ? error.message : "Could not complete the OAuth connection",
    );
  }
}
