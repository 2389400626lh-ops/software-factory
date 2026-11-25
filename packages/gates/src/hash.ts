/**
 * Hashing for gate definitions and failure fingerprints.
 *
 * Uses WebCrypto (`crypto.subtle`), which Node 24 and Bun both provide as a global, so there is
 * no runtime-specific import here. That is why these functions are async.
 */
import type { GateSpec } from "./contract.ts";

const encoder = new TextEncoder();
const HEX_64 = /^[a-f0-9]{64}$/;
const SHA256_REF = /^sha256:[a-f0-9]{64}$/;

/** sha256 of a string's UTF-8 bytes, as 64 lowercase hex digits. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * JSON with one spelling per value: object keys sorted by UTF-16 code unit, no whitespace,
 * `undefined` properties left out (as JSON.stringify does). Two specs that differ only in key
 * order or formatting give the same text, so the same digest.
 *
 * A bigint is written as the integer it holds, so `3n` and `3` agree. YAML readers that keep
 * integers exact produce bigints.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError(`canonical JSON can't hold ${String(value)}`);
      }
      // JSON.stringify writes -0 as "0" and uses the shortest round-trip form.
      return JSON.stringify(value);
    case "bigint":
      return value.toString();
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
      }
      const record = value as Record<string, unknown>;
      const fields = Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
      return `{${fields.join(",")}}`;
    }
    default:
      throw new TypeError(`canonical JSON can't hold a ${typeof value}`);
  }
}

/** `sha256:<hex>` of a value's canonical JSON. */
export async function digestOf(value: unknown): Promise<string> {
  return `sha256:${await sha256Hex(canonicalJson(value))}`;
}

/**
 * The digest of a gate definition: `sha256:<hex>` of the canonical JSON of its spec. With the
 * artifact hash and the base SHA it is the cache key, so any change to the spec (a limit, a
 * path, the enforcement level) re-runs the gate.
 */
export function definitionDigest(spec: GateSpec): Promise<string> {
  return digestOf(spec);
}

/**
 * Normalizes a sha256 to the `sha256:<hex>` form the v1beta1 schemas use. Accepts that form or
 * bare hex. Returns undefined for anything else.
 */
export function toSha256Ref(hash: string): string | undefined {
  if (SHA256_REF.test(hash)) return hash;
  if (HEX_64.test(hash)) return `sha256:${hash}`;
  return undefined;
}
