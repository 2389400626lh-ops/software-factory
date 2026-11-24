import { createPrivateKey } from "node:crypto";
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
  let key: Promise<CryptoKey> | undefined;
  let cached: { token: string; expires: number } | undefined;
  const jwt: TokenProvider = {
    async getToken() {
      try {
        // WebCrypto imports PKCS#8. Normalize both supported PEM containers before signing.
        key ??= crypto.subtle.importKey(
          "pkcs8",
          createPrivateKey(options.privateKeyPem).export({ format: "der", type: "pkcs8" }),
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["sign"],
        );
        const seconds = Math.floor(now() / 1000);
        const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
        const data =
          encode({ alg: "RS256", typ: "JWT" }) +
          "." +
          encode({ iat: seconds - 60, exp: seconds + 540, iss: String(options.appId) });
        const signature = await crypto.subtle.sign(
          "RSASSA-PKCS1-v1_5",
          await key,
          new TextEncoder().encode(data),
        );
        return success(`${data}.${Buffer.from(signature).toString("base64url")}`);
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
