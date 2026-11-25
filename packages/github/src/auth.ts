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
  let cached: { token: string; expires: number } | undefined;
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
  return {
    async getToken(signal) {
      if (cached && now() < cached.expires - 60_000) return success(cached.token);
      const minted = await client.request(
        `app/installations/${options.installationId}/access_tokens`,
        (value) => {
          const data = object(value);
          const token = string(data.token);
          const expires = Date.parse(string(data.expires_at));
          if (!token || !(expires > now())) throw Error();
          return { token, expires };
        },
        { method: "POST", signal },
      );
      if (!minted.ok) return minted;
      cached = minted.value;
      return success(cached.token);
    },
  };
}
