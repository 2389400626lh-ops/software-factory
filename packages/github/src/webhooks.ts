import { createHmac, timingSafeEqual } from "node:crypto";
import { sha } from "./change.ts";
import { array, count, failure, object, repoPath, string, success } from "./client.ts";

export function verifyWebhookSignature(
  body: Uint8Array | string,
  signature: string | null,
  secret: string,
): boolean {
  if (!secret || !signature || !/^sha256=[0-9a-f]{64}$/.test(signature)) return false;
  const actual = createHmac("sha256", secret).update(body).digest();
  return timingSafeEqual(actual, Buffer.from(signature.slice(7), "hex"));
}
export function parsePullRequestEvent(event: string, raw: Uint8Array | string) {
  if (event !== "pull_request") return failure("Unsupported webhook event");
  try {
    const data = object(JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw))),
      pr = object(data.pull_request),
      user = object(pr.user);
    const slug = string(object(data.repository).full_name);
    repoPath(slug);
    const number = count(data.number);
    if (!number || pr.number !== number) throw Error();
    const login = string(user.login);
    const installationId =
      data.installation == null ? undefined : count(object(data.installation).id);
    return success({
      action: string(data.action),
      slug,
      number,
      headSha: sha(object(pr.head).sha),
      baseSha: sha(object(pr.base).sha),
      labels: array(pr.labels).map((l) => string(object(l).name)),
      author: {
        login,
        kind: user.type === "Bot" || login.endsWith("[bot]") ? ("bot" as const) : ("user" as const),
      },
      installationId,
    });
  } catch {
    return failure("Malformed pull_request webhook");
  }
}
