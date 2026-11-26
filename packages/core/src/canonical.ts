import { createHash } from "node:crypto";
import type { Sha256 } from "@agentrail/contracts";

/** Canonical JSON: object keys sorted, no whitespace. The same value always gives the same text. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** `sha256:` + the hex SHA-256 of `text` as UTF-8. */
export function sha256(text: string): Sha256 {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}
