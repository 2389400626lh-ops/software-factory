import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { ChangeKey, ForgeBinding, ForgeChange } from "../contract.ts";
import { object, positiveId } from "../http.ts";

export type ForgejoWebhookVerification =
  | { ok: true; digest: string; deliveryId?: string }
  | { ok: false; code: "missing_signature" | "bad_signature" | "unsupported"; message: string };

export type ForgejoWebhookRead =
  | { ok: true; change: ForgeChange }
  | { ok: false; code: "malformed" | "unsupported_event"; message: string };

function verify(
  body: Uint8Array,
  headers: Readonly<Record<string, string>>,
  secrets: readonly string[],
): ForgejoWebhookVerification {
  if (body.byteLength > 10 * 1024 * 1024)
    return { ok: false, code: "unsupported", message: "Forgejo payload is too large" };
  const normalized = Object.entries(headers).map(
    ([key, value]) => [key.toLowerCase(), value] as const,
  );
  const signatures = normalized
    .filter(([key]) => key === "x-forgejo-signature" || key === "x-gitea-signature")
    .map(([, value]) => value);
  if (!signatures.length)
    return { ok: false, code: "missing_signature", message: "Missing Forgejo signature" };
  const invalid = {
    ok: false,
    code: "bad_signature",
    message: "Invalid Forgejo signature",
  } as const;
  if (signatures.some((value) => !/^[a-f0-9]{64}$/i.test(value))) return invalid;
  const supplied = signatures.map((value) => Buffer.from(value, "hex"));
  let matched = false;
  for (const secret of secrets) {
    const expected = createHmac("sha256", secret).update(body).digest();
    let agrees = true;
    for (const candidate of supplied) agrees = timingSafeEqual(candidate, expected) && agrees;
    matched = (agrees && secret.length > 0) || matched;
  }
  if (!matched) return invalid;

  // Delivery headers are unsigned. Preserve a valid ID for correlation and key admission by digest.
  const ids = normalized
    .filter(([key]) => key === "x-forgejo-delivery" || key === "x-gitea-delivery")
    .map(([, value]) => value.toLowerCase());
  const deliveryId = ids[0];
  return {
    ok: true,
    digest: `sha256:${createHash("sha256").update(body).digest("hex")}`,
    ...(deliveryId &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(deliveryId) &&
      ids.every((id) => id === deliveryId) && { deliveryId }),
  };
}

export function forgejoWebhook(
  binding: Readonly<ForgeBinding>,
  readChange: (key: ChangeKey, signal?: AbortSignal) => Promise<ForgeChange>,
) {
  async function read(body: Uint8Array, signal?: AbortSignal): Promise<ForgejoWebhookRead> {
    let number: number;
    try {
      const payload = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)));
      if (!payload.pull_request)
        return {
          ok: false,
          code: "unsupported_event",
          message: "Expected a Forgejo pull request hint",
        };
      if (String(positiveId(object(payload.repository).id)) !== binding.repoId)
        throw Error("Mismatched repository");
      number = positiveId(object(payload.pull_request).number);
      if (payload.number !== undefined && payload.number !== number)
        throw Error("Mismatched pull request number");
    } catch {
      return { ok: false, code: "malformed", message: "Invalid or mismatched Forgejo webhook" };
    }
    return { ok: true, change: await readChange({ repoId: binding.repoId, number }, signal) };
  }
  return { verify, read };
}
