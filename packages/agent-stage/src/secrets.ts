/**
 * Keeping secrets out of the sandbox and out of what the attempt returns.
 *
 * Two kinds of secret are in play: the upstream forge credential, which only
 * the git proxy may hold (the executor sees it only because it hands the proxy
 * the function that fetches it), and the git session URL, which the sandbox
 * needs but which must never appear in an event, a log or an artifact.
 */
import { findRawCredentials } from "@agentrail/harness";

/** Value shapes of well-known credentials, whatever variable holds them. */
const CREDENTIAL_SHAPES: readonly RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{16,}/g,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{40,}/g,
  /\bsfrun_[a-f0-9]{64}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bxapp-\d-[A-Za-z0-9-]{16,}/g,
  /\blin_api_[A-Za-z0-9]{20,}/g,
  /\btskey-(?:auth|client|api)-[A-Za-z0-9_-]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /-----BEGIN ([A-Z ]*PRIVATE KEY)-----(?:[A-Za-z0-9+/=\s]|\\[nr])*(?:-----END \1-----)?/g,
];

export type SecretGuard = {
  /** A credential the sandbox must never see: refused on the way in, redacted on the way out. */
  addCredential(secret: string): void;
  /** Text to keep out of what the attempt returns (the git session URL): redacted only. */
  addRedaction(text: string): void;
  /** Names of env vars that carry a credential, by name or by value. Values are never returned. */
  checkEnv(env: Readonly<Record<string, string>>): string[];
  /** True when the text carries a known credential. */
  leaks(text: string): boolean;
  /** Replaces every credential and redaction with `[redacted]`. */
  redact(text: string): string;
};

export function createSecretGuard(): SecretGuard {
  const credentials = new Set<string>();
  const redactions = new Set<string>();
  const known = (text: string) => {
    for (const secret of credentials) if (text.includes(secret)) return true;
    return false;
  };
  return {
    addCredential(secret) {
      // Short strings would match ordinary words.
      if (secret.length >= 8) credentials.add(secret);
    },
    addRedaction(text) {
      if (text.length >= 8) redactions.add(text);
    },
    checkEnv(env) {
      const named = findRawCredentials(env);
      const valued = Object.entries(env)
        .filter(
          ([, value]) => known(value) || CREDENTIAL_SHAPES.some((re) => value.search(re) !== -1),
        )
        .map(([name]) => name);
      return [...new Set([...named, ...valued])];
    },
    leaks(text) {
      return known(text);
    },
    redact(text) {
      let out = text;
      // Longest first, so a secret that contains another is replaced whole.
      for (const secret of [...credentials, ...redactions].sort((a, b) => b.length - a.length)) {
        if (out.includes(secret)) out = out.split(secret).join("[redacted]");
      }
      for (const shape of CREDENTIAL_SHAPES) out = out.replace(shape, "[redacted]");
      return out;
    },
  };
}

/**
 * The parts of a git session URL that carry its secret: the URL itself, its
 * user info, and any long path segment or query value. The URL's format is the
 * proxy's business, so everything that could be the secret is redacted.
 */
export function sessionUrlSecrets(remoteUrl: string): string[] {
  const out = [remoteUrl];
  try {
    const url = new URL(remoteUrl);
    out.push(url.href);
    if (url.username) out.push(decodeURIComponent(url.username));
    if (url.password) out.push(decodeURIComponent(url.password));
    for (const segment of url.pathname.split("/")) if (segment.length >= 16) out.push(segment);
    for (const value of url.searchParams.values()) if (value.length >= 16) out.push(value);
  } catch {
    // Not a URL: the whole string is what we have.
  }
  return out;
}

/** Applies `redact` to every string inside a JSON value. */
export function redactDeep<T>(value: T, redact: (text: string) => string): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, redact)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactDeep(item, redact)]),
    ) as T;
  }
  return value;
}
