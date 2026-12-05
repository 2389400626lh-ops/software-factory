import type { ForgeBinding, ForgeChange } from "@agentrail/forges";
import type {
  InboundDelivery,
  ParseResult,
  SourceSecrets,
  VerifiedDelivery,
  VerifyResult,
} from "../contract.ts";
import { deliveryDigest, type ForgeIntakeResult, observe } from "../gitlab.ts";

type Webhook = {
  verify(
    body: Uint8Array,
    headers: Readonly<Record<string, string>>,
    secrets: readonly string[],
  ): { ok: true; digest: string; deliveryId?: string } | Extract<VerifyResult, { ok: false }>;
  read(
    body: Uint8Array,
    signal?: AbortSignal,
  ): Promise<{ ok: true; change: ForgeChange } | Extract<ParseResult, { ok: false }>>;
};

type Source<Cursor> = {
  binding: Readonly<ForgeBinding>;
  webhook: Webhook;
  poll(
    cursor?: Cursor,
    signal?: AbortSignal,
  ): Promise<{ observations: ForgeChange[]; next: Cursor }>;
};

type ForgejoVerifiedDelivery = VerifiedDelivery & { providerDeliveryId?: string };
const provider = "forgejo";
const types = [provider] as const;

export function createForgejoIntake<Cursor>(client: Source<Cursor>) {
  const { binding } = client;

  function verify(
    delivery: InboundDelivery,
    secrets: SourceSecrets,
  ): { ok: true; delivery: ForgejoVerifiedDelivery } | Extract<VerifyResult, { ok: false }> {
    if (
      delivery.transport !== "webhook" ||
      delivery.sourceId !== binding.sourceId ||
      secrets.sourceId !== binding.sourceId
    )
      return {
        ok: false,
        code: "unsupported",
        message: "Forgejo requires source-bound webhook ingress",
      };
    const proof = client.webhook.verify(delivery.body, delivery.headers, secrets.secrets);
    if (!proof.ok) return proof;
    return {
      ok: true,
      delivery: {
        body: Uint8Array.from(delivery.body),
        headers: {},
        provider,
        sourceId: binding.sourceId,
        receivedAt: delivery.receivedAt,
        transport: delivery.transport,
        auth: "signature",
        eventKey: proof.digest,
        ...(proof.deliveryId && { providerDeliveryId: proof.deliveryId }),
      },
    };
  }

  function observation(change: ForgeChange, auth: "signature" | "poll") {
    return observe(binding, provider, auth, {
      type: types[0],
      number: change.number,
      title: change.title,
      body: change.body,
      url: change.url,
      actor: change.author,
      revision: change.revision,
      unique: JSON.stringify([
        change.base,
        change.baseRef,
        change.headRef,
        change.state,
        change.draft,
      ]),
      fields: {
        resource: "pull_request",
        state: change.state,
        head: change.head,
        base: change.base,
        headRef: change.headRef,
        baseRef: change.baseRef,
        sourceRepoId: change.sourceRepoId,
        draft: change.draft,
      },
    });
  }

  async function parse(
    delivery: VerifiedDelivery,
    signal?: AbortSignal,
  ): Promise<ForgeIntakeResult> {
    if (
      delivery.provider !== provider ||
      delivery.auth !== "signature" ||
      delivery.sourceId !== binding.sourceId ||
      delivery.transport !== "webhook" ||
      delivery.eventKey !== deliveryDigest(delivery.body)
    )
      return { ok: false, code: "unsupported_event", message: "Forgejo webhook proof required" };
    const result = await client.webhook.read(delivery.body, signal);
    if (!result.ok) return result;
    return {
      ok: true,
      observations: [
        {
          ...observation(result.change, "signature"),
          deliveryId: `${binding.sourceId}:${delivery.eventKey}`,
        },
      ],
    };
  }

  return {
    kind: provider,
    provider,
    types,
    verify,
    parse,
    async poll(cursor?: Cursor, signal?: AbortSignal) {
      const page = await client.poll(cursor, signal);
      return {
        observations: page.observations.map((change) => observation(change, "poll")),
        next: page.next,
      };
    },
  };
}
