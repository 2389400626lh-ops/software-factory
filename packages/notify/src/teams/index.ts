import type { RiskTier } from "@agentrail/contracts";
import { allowedOutboundUrl } from "@agentrail/net/outbound";
import { createOutboundTransport, outboundTransport } from "@agentrail/net/outbound-transport";
import type { DeliveryResult } from "../contract.ts";
import { post, successful, transient } from "../http.ts";

export interface TeamsCardInput {
  /** Server-generated HTTPS link to a scoped web route that authenticates its viewer. */
  evidenceUrl: string;
  risk: RiskTier;
  stale: boolean;
  webRequired: boolean;
  /** Opaque token issued by the Teams approval callback service for this destination. */
  nonce?: string;
}

type CardAction =
  | { type: "Action.OpenUrl"; title: string; url: string }
  | {
      type: "Action.Execute";
      title: string;
      verb: "approve";
      associatedInputs: "none";
      data: { nonce: string };
    };

export function renderTeamsCard(input: TeamsCardInput) {
  const url = new URL(input.evidenceUrl);
  if (url.protocol !== "https:" || url.username || url.password)
    throw new TypeError("Invalid Teams evidence URL");
  const actions: CardAction[] = [{ type: "Action.OpenUrl", title: "Review on web", url: url.href }];
  const { nonce } = input;
  if (
    (input.risk === "low" || input.risk === "medium") &&
    input.stale === false &&
    input.webRequired === false &&
    nonce !== undefined &&
    /^[A-Za-z0-9_-]{43}$/.test(nonce)
  ) {
    actions.push({
      type: "Action.Execute",
      title: "Approve",
      verb: "approve",
      associatedInputs: "none",
      data: { nonce },
    });
  }
  return {
    type: "AdaptiveCard",
    $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
    version: "1.4",
    body: [{ type: "TextBlock", text: "An approval needs review.", wrap: true }],
    actions,
  };
}

export interface TeamsCardDestination {
  /** From an enrolled conversation or a verified Bot Framework activity. */
  serviceUrl: string;
  conversationId: string;
  replyToId?: string;
}

// Keep in sync with the inbound verifier in packages/teams/src/bot-framework.ts.
const serviceHosts = new Set([
  "smba.trafficmanager.net",
  "smba.infra.gcc.teams.microsoft.com",
  "smba.infra.gov.teams.microsoft.us",
  "smba.infra.dod.teams.microsoft.us",
]);

function connectorEndpoint(destination: TeamsCardDestination): URL {
  const url = new URL(destination.serviceUrl);
  if (!allowedOutboundUrl(url) || !serviceHosts.has(url.hostname) || url.port || url.search)
    throw new TypeError("Invalid Teams service URL");
  const { conversationId, replyToId } = destination;
  const ids = replyToId === undefined ? [conversationId] : [conversationId, replyToId];
  if (ids.some((id) => !id.trim() || id === "." || id === ".." || id.length > 1024))
    throw new TypeError("Invalid Teams activity destination");
  url.pathname = `${url.pathname.replace(/\/$/, "")}/v3/conversations/${encodeURIComponent(conversationId)}/activities`;
  if (replyToId !== undefined) url.pathname += `/${encodeURIComponent(replyToId)}`;
  return url;
}

export interface TeamsDeliveryOptions {
  /** Supplies the bot's connector-scoped access token. */
  getToken(): Promise<string>;
  /** Optional DNS and dial dependencies for the guarded transport. */
  outbound?: Parameters<typeof createOutboundTransport>[0];
}

/** Send the opaque attachment to the verified/enrolled Teams destination. */
export async function deliverTeamsCard(
  destination: TeamsCardDestination,
  input: TeamsCardInput,
  options: TeamsDeliveryOptions,
  signal?: AbortSignal,
): Promise<DeliveryResult> {
  let url: URL;
  let card: ReturnType<typeof renderTeamsCard>;
  try {
    url = connectorEndpoint(destination);
    card = renderTeamsCard(input);
  } catch {
    return { ok: false, error: { code: "teams_invalid_card_or_destination" }, retryable: false };
  }

  try {
    signal?.throwIfAborted();
    const token = await options.getToken();
    const status = await post(
      options.outbound ? createOutboundTransport(options.outbound) : outboundTransport,
      url,
      { authorization: `Bearer ${token}`, "content-type": "application/json" },
      JSON.stringify({
        type: "message",
        ...(destination.replyToId === undefined ? {} : { replyToId: destination.replyToId }),
        attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content: card }],
      }),
      signal,
    );
    return successful(status)
      ? { ok: true }
      : { ok: false, error: { code: "teams_http", status }, retryable: transient(status) };
  } catch {
    return signal?.aborted
      ? { ok: false, error: { code: "aborted" }, retryable: false }
      : { ok: false, error: { code: "teams_transport" }, retryable: true };
  }
}
