import { createHash, timingSafeEqual } from "node:crypto";
import {
  type ChangeKey,
  digest,
  type ForgeAdapter,
  type ForgeBinding,
  type ForgeChange,
  type ForgeClient,
} from "@agentrail/forges";
import type {
  InboundDelivery,
  ParseResult,
  SourceSecrets,
  VerifiedDelivery,
  VerifyResult,
} from "../contract.ts";
import {
  deliveryDigest,
  deliveryUuid,
  type ForgeIntakeObservation,
  type ForgeIntakeResult,
  id,
  observe,
} from "../gitlab.ts";
import { jsonBody, object, refuse } from "../push/signature.ts";

export type AzureDevOpsVerifiedDelivery = Omit<
  VerifiedDelivery,
  "provider" | "transport" | "auth"
> & {
  provider: "azure_devops";
  transport: "webhook";
  auth: "token";
};

export type AzureDevOpsWebhookOptions = {
  /** Lowercase header name used for the subscription token. Basic credentials are also supported. */
  secretHeader?: string;
};

type WorkItem = {
  number: number;
  revision: number;
  occurredAt?: string;
  title: string;
  body: string;
  url: string;
  state: string;
  author?: NonNullable<ForgeChange["author"]>;
};

// Keep the read port structural while the public forge barrels are integrated.
type Reader = {
  binding: Readonly<ForgeBinding>;
  scope: { organizationId: string; projectId: string };
  readChangeState(key: ChangeKey, signal?: AbortSignal): Promise<ForgeChange>;
  readWorkItem(number: number, signal?: AbortSignal): Promise<WorkItem>;
};

type PollReader = Reader &
  ForgeClient & {
    kind: "azure_devops";
    pollChanges(
      offset: number,
      signal?: AbortSignal,
    ): Promise<{ changes: ForgeChange[]; next: number | undefined }>;
    pollWorkItems(
      after: number,
      signal?: AbortSignal,
    ): Promise<{ workItems: WorkItem[]; next: number | undefined }>;
  };

export type AzureDevOpsPollCursor = {
  binding: string;
  resource: "changes" | "work_items";
  offset: number;
};

const pullEvents = new Set([
  "git.pullrequest.created",
  "git.pullrequest.updated",
  "git.pullrequest.merged",
]);
const workEvents = new Set(["workitem.created", "workitem.updated", "workitem.restored"]);
const types = ["azure_devops.pull_request", "azure_devops.work_item"] as const;
type Refusal = Extract<ParseResult, { ok: false }>;
type Hint = { resource: "change" | "work_item"; number: number };

function password(authorization: string) {
  const match = /^Basic ([a-z0-9+/]+={0,2})$/i.exec(authorization);
  const encoded = match?.[1];
  if (!encoded) return;
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.toString("base64") !== encoded) return;
  const separator = bytes.indexOf(58);
  if (separator > 0) return bytes.subarray(separator + 1);
}

function bindScope(client: Reader) {
  const { binding, scope } = client;
  return digest(
    binding.tenantId,
    binding.teamId,
    binding.projectId,
    binding.sourceId,
    binding.origin,
    binding.repoId,
    scope.organizationId,
    scope.projectId,
  );
}

function pullObservation(
  binding: Readonly<ForgeBinding>,
  change: ForgeChange,
  auth: "token" | "poll",
) {
  return observe(binding, "azure_devops", auth, {
    type: types[0],
    number: change.number,
    title: change.title,
    body: change.body,
    url: change.url,
    actor: change.author,
    revision: change.revision,
    unique: digest(
      change.state,
      change.base,
      change.title,
      change.body,
      change.headRef,
      change.baseRef,
      String(change.draft),
      change.landed ?? "",
    ),
    fields: { state: change.state, head: change.head, base: change.base, draft: change.draft },
  });
}

function workObservation(binding: Readonly<ForgeBinding>, item: WorkItem, auth: "token" | "poll") {
  return observe(binding, "azure_devops", auth, {
    type: types[1],
    number: item.number,
    title: item.title,
    body: item.body,
    url: item.url,
    actor: item.author,
    revision: item.occurredAt,
    unique: String(item.revision),
    fields: { state: item.state, revision: item.revision },
  });
}

export function createAzureDevOpsWebhook(client: Reader, options: AzureDevOpsWebhookOptions = {}) {
  const { binding, scope } = client;
  const secretHeader = options.secretHeader ?? "x-azure-devops-webhook-secret";
  if (!/^[a-z0-9][a-z0-9-]*$/.test(secretHeader) || secretHeader === "authorization")
    throw Error("Invalid Azure DevOps token header");

  function eventKey(body: Uint8Array, payload = jsonBody(body)) {
    return digest(
      bindScope(client),
      deliveryUuid(typeof payload?.id === "string" ? payload.id : undefined) ?? "",
      deliveryDigest(body),
    );
  }

  function verify(
    inbound: InboundDelivery,
    secrets: SourceSecrets,
  ): Extract<VerifyResult, { ok: false }> | { ok: true; delivery: AzureDevOpsVerifiedDelivery } {
    if (
      inbound.sourceId !== binding.sourceId ||
      secrets.sourceId !== binding.sourceId ||
      inbound.transport !== "webhook"
    )
      return refuse("unsupported", "Azure DevOps requires source-bound webhook ingress");
    if (inbound.body.byteLength > 10 * 1024 * 1024)
      return refuse("unsupported", "Azure DevOps payload is too large");
    const header = inbound.headers[secretHeader];
    const basic = inbound.headers.authorization;
    if (!header && !basic)
      return refuse("missing_signature", "Missing Azure DevOps subscription token");
    if ((header && basic) || (header ?? basic ?? "").length > 4096)
      return refuse("bad_signature", "Invalid Azure DevOps subscription credentials");
    const provided = header ? Buffer.from(header) : password(basic ?? "");
    if (!provided?.length)
      return refuse("bad_signature", "Invalid Azure DevOps subscription credentials");
    const presented = createHash("sha256").update(provided).digest();
    let valid = false;
    for (const secret of secrets.secrets) {
      const expected = createHash("sha256").update(secret).digest();
      // Provision a cryptographically random per-subscription secret. Digesting first gives
      // timingSafeEqual two fixed-size buffers and lets rotations compare every candidate.
      valid = (timingSafeEqual(presented, expected) && Buffer.byteLength(secret) >= 32) || valid;
    }
    if (!valid) return refuse("bad_signature", "Invalid Azure DevOps subscription token");
    const body = new Uint8Array(inbound.body);
    return {
      ok: true,
      delivery: {
        sourceId: binding.sourceId,
        transport: "webhook",
        provider: "azure_devops",
        auth: "token",
        receivedAt: inbound.receivedAt,
        body,
        headers: {},
        eventKey: eventKey(body),
      },
    };
  }

  function hint(delivery: AzureDevOpsVerifiedDelivery): Hint | Refusal {
    if (
      delivery.provider !== "azure_devops" ||
      delivery.auth !== "token" ||
      delivery.transport !== "webhook" ||
      delivery.sourceId !== binding.sourceId
    )
      return {
        ok: false,
        code: "unsupported_event",
        message: "Azure DevOps subscription proof required",
      };
    const payload = jsonBody(delivery.body);
    const containers = object(payload?.resourceContainers);
    const resource = object(payload?.resource);
    const organization = object(containers?.account ?? containers?.collection);
    const project = object(containers?.project);
    const event = payload?.eventType;
    const malformed = {
      ok: false,
      code: "malformed",
      message: "Invalid or mismatched Azure DevOps webhook",
    } as const;
    if (
      !resource ||
      typeof event !== "string" ||
      eventKey(delivery.body, payload) !== delivery.eventKey ||
      String(organization?.id).toLowerCase() !== scope.organizationId ||
      String(project?.id).toLowerCase() !== scope.projectId
    )
      return malformed;
    if (pullEvents.has(event)) {
      const repository = object(resource.repository);
      const number = id(resource.pullRequestId);
      if (String(repository?.id).toLowerCase() !== binding.repoId || !number) return malformed;
      return { resource: "change", number };
    }
    if (workEvents.has(event)) {
      const number = id(resource.workItemId ?? resource.id);
      return number ? { resource: "work_item", number } : malformed;
    }
    return {
      ok: false,
      code: "unsupported_event",
      message: "Unsupported Azure DevOps service hook",
    };
  }

  async function parse(
    delivery: AzureDevOpsVerifiedDelivery,
    signal?: AbortSignal,
  ): Promise<ForgeIntakeResult> {
    const target = hint(delivery);
    if ("ok" in target) return target;
    const { resource, number } = target;
    if (resource === "change") {
      const current = await client.readChangeState({ repoId: binding.repoId, number }, signal);
      if (current.number !== number || current.repoId !== binding.repoId)
        return { ok: false, code: "malformed", message: "Unexpected Azure DevOps pull request" };
      return { ok: true, observations: [pullObservation(binding, current, "token")] };
    }
    const item = await client.readWorkItem(number, signal);
    if (item.number !== number)
      return { ok: false, code: "malformed", message: "Unexpected Azure DevOps work item" };
    return { ok: true, observations: [workObservation(binding, item, "token")] };
  }
  return { provider: "azure_devops" as const, types, verify, parse };
}

export function createAzureDevOpsForge(client: PollReader, options?: AzureDevOpsWebhookOptions) {
  const webhook = createAzureDevOpsWebhook(client, options);
  const binding = bindScope(client);
  return {
    ...client,
    webhook,
    async poll(cursor?: AzureDevOpsPollCursor, signal?: AbortSignal) {
      if (
        cursor &&
        (cursor.binding !== binding || !["changes", "work_items"].includes(cursor.resource))
      )
        throw Error("Invalid Azure DevOps polling cursor");
      const offset = cursor?.offset ?? 0;
      if (cursor?.resource === "work_items") {
        const { workItems, next } = await client.pollWorkItems(offset, signal);
        return {
          observations: workItems.map((item) => workObservation(client.binding, item, "poll")),
          next: {
            binding,
            resource: next === undefined ? "changes" : "work_items",
            offset: next ?? 0,
          },
        } satisfies { observations: ForgeIntakeObservation[]; next: AzureDevOpsPollCursor };
      }
      const { changes, next } = await client.pollChanges(offset, signal);
      return {
        observations: changes.map((change) => pullObservation(client.binding, change, "poll")),
        next: {
          binding,
          resource: next === undefined ? "work_items" : "changes",
          offset: next ?? 0,
        },
      } satisfies { observations: ForgeIntakeObservation[]; next: AzureDevOpsPollCursor };
    },
  } satisfies ForgeAdapter<typeof webhook, ForgeIntakeObservation, AzureDevOpsPollCursor>;
}
