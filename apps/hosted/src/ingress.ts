import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { KmsVault } from "@agentrail/broker/kms-vault";
import type { Repo } from "./model.ts";
import { fail } from "./model.ts";
export async function authenticateDelivery(
  headers: Headers,
  bytes: Uint8Array,
  repo: Repo,
  vault: KmsVault,
) {
  const secret = await vault.getSecret("integration", `webhook_secret/${repo.id}`);
  if (!secret) fail(401, "Webhook authentication failed");
  const supplied =
    headers.get(
      repo.forge === "gitlab"
        ? "x-gitlab-token"
        : repo.forge === "github"
          ? "x-hub-signature-256"
          : "x-hub-signature",
    ) ?? "";
  const expected =
    repo.forge === "gitlab"
      ? secret.expose()
      : `sha256=${createHmac("sha256", secret.expose()).update(bytes).digest("hex")}`;
  const hash = (s: string) => createHash("sha256").update(s).digest();
  if (!timingSafeEqual(hash(expected), hash(supplied))) fail(401, "Webhook authentication failed");
  // Intake currently accepts tasks only through the web workflow. Store a receipt without
  // retaining or reflecting arbitrary webhook payload fields.
  return createHash("sha256").update(repo.id).update(bytes).digest("hex");
}
