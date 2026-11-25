import { secret, signAppJwt } from "@agentrail/github-app";
import {
  createGitHubClient,
  failure,
  object,
  string,
  success,
  type TokenProvider,
  type TransportOptions,
} from "./client.ts";

export interface AppOptions extends TransportOptions {
  appId: string | number;
  installationId: number;
  privateKeyPem: string;
  now?: () => number;
}
export function appTokenProvider(options: AppOptions): TokenProvider {
  const now = options.now ?? Date.now;
  const privateKey = secret(options.privateKeyPem);
  let cached: { token: string; expiresAt: number } | undefined;
  const jwt: TokenProvider = {
    async getToken() {
      try {
        const signed = await signAppJwt({ privateKey, issuer: options.appId, now: now() });
        return signed.ok ? success(signed.value.expose()) : failure(signed.error.message);
      } catch {
        return failure("Unable to sign GitHub App JWT");
      }
    },
  };
  const client = createGitHubClient({ ...options, tokenProvider: jwt });
  async function getTokenWithExpiry(signal: AbortSignal) {
    if (cached && now() < cached.expiresAt - 60_000) return success({ ...cached });
    const minted = await client.request(
      `app/installations/${options.installationId}/access_tokens`,
      (value) => {
        const data = object(value);
        const token = string(data.token);
        const expiresAt = Date.parse(string(data.expires_at));
        if (!token || !(expiresAt > now())) throw Error();
        return { token, expiresAt };
      },
      { method: "POST", signal },
    );
    if (!minted.ok) return failure("Could not obtain installation token", minted.error.status);
    cached = minted.value;
    return success({ ...cached });
  }
  return {
    getTokenWithExpiry,
    async getToken(signal) {
      const result = await getTokenWithExpiry(signal);
      return result.ok ? success(result.value.token) : result;
    },
  };
}
