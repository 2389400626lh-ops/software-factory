/**
 * Block Kit approval cards (https://docs.slack.dev/block-kit/).
 *
 * A card offers an Approve button only for a low-tier approval whose policy accepts Slack and asks
 * for no written reason and no viewing of the artifact first. Every other approval, high tier
 * above all, gets a card with a link to the run on the web, where the friction the policy asks for
 * is enforced. Requesting changes and rejecting need a comment, so they are always on the web.
 *
 * The button's value names the run, the approval and the exact artifacts shown (`bindsTo`). It
 * isn't trusted: an interaction re-reads the approval, re-checks this mode, and the coordinator
 * refuses a decision whose bindings differ from the approval's.
 */
import type { ApprovalInboxItem, Binding } from "@agentrail/contracts";

export const APPROVE_ACTION_ID = "factory.approve";
/** Slack's limit on a button's value. */
const MAX_VALUE = 2000;

export type CardMode = { kind: "buttons" } | { kind: "link"; why: string };

export type CardValue = { v: 1; run: string; approval: string; bindsTo: Binding[] };

const sha256 = /^sha256:[0-9a-f]{64}$/;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,199}$/;

export function encodeCardValue(value: CardValue): string {
  return JSON.stringify(value);
}

export function decodeCardValue(text: unknown): CardValue | undefined {
  if (typeof text !== "string" || text.length > MAX_VALUE) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (v.v !== 1 || typeof v.run !== "string" || typeof v.approval !== "string") return undefined;
  if (!identifier.test(v.run) || !identifier.test(v.approval)) return undefined;
  if (!Array.isArray(v.bindsTo) || !v.bindsTo.length || v.bindsTo.length > 16) return undefined;
  const bindsTo: Binding[] = [];
  for (const b of v.bindsTo) {
    if (!b || typeof b !== "object") return undefined;
    const { name, hash } = b as Record<string, unknown>;
    if (typeof name !== "string" || !identifier.test(name)) return undefined;
    if (typeof hash !== "string" || !sha256.test(hash)) return undefined;
    bindsTo.push({ name, hash });
  }
  return { v: 1, run: v.run, approval: v.approval, bindsTo };
}

function valueFor(item: ApprovalInboxItem): CardValue {
  return {
    v: 1,
    run: item.run.id,
    approval: item.approval.approvalId,
    bindsTo: item.approval.approving.map(({ name, hash }) => ({ name, hash })),
  };
}

/** Whether a card for this approval may carry buttons. Fails closed to the web link. */
export function cardMode(item: ApprovalInboxItem): CardMode {
  const { friction, approving } = item.approval;
  if (item.riskTier !== "low")
    return {
      kind: "link",
      why: `${item.riskTier ?? "unknown"}-tier approvals are decided on the web`,
    };
  if (friction.channels.length && !friction.channels.includes("slack"))
    return { kind: "link", why: "this approval's policy doesn't accept decisions from Slack" };
  if (friction.reason) return { kind: "link", why: "this approval needs a written reason" };
  if (friction.viewArtifact)
    return { kind: "link", why: "this approval needs you to open what you're approving" };
  if (!approving.length) return { kind: "link", why: "this approval names no artifact" };
  if (!decodeCardValue(encodeCardValue(valueFor(item))))
    return { kind: "link", why: "this approval doesn't fit on a card" };
  return { kind: "buttons" };
}

/** Escapes text for mrkdwn so a title can't mention @channel or forge a link. */
export function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function clip(text: string, max: number) {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function runUrl(webBaseUrl: string, runId: string): string {
  const base = webBaseUrl.endsWith("/") ? webBaseUrl : `${webBaseUrl}/`;
  return new URL(`runs/${encodeURIComponent(runId)}`, base).toString();
}

export type Card = { text: string; blocks: unknown[] };

export function approvalCard(item: ApprovalInboxItem, options: { webBaseUrl: string }): Card {
  const mode = cardMode(item);
  const url = runUrl(options.webBaseUrl, item.run.id);
  const title = clip(item.title, 140);
  const artifacts = item.approval.approving
    .map((a) => {
      const label = escapeMrkdwn(clip(a.label ?? `${a.name} v${a.version ?? 1}`, 80));
      return a.url && /^https?:\/\//.test(a.url) ? `<${a.url}|${label}>` : label;
    })
    .join(", ");
  const facts = [
    `*Risk:* ${item.riskTier ?? "unknown"}`,
    `*Quorum:* ${item.approval.quorum.received} of ${item.approval.quorum.required}`,
    ...(artifacts ? [`*Approving:* ${artifacts}`] : []),
  ];
  const blocks: unknown[] = [
    { type: "header", text: { type: "plain_text", text: clip(`Approval: ${title}`, 150) } },
    {
      type: "section",
      text: { type: "mrkdwn", text: clip(escapeMrkdwn(item.why), 2900) },
    },
    {
      type: "context",
      elements: facts.map((text) => ({ type: "mrkdwn", text: clip(text, 2900) })),
    },
  ];
  if (mode.kind === "buttons") {
    blocks.push({
      type: "actions",
      block_id: "factory.approval",
      elements: [
        {
          type: "button",
          action_id: APPROVE_ACTION_ID,
          style: "primary",
          text: { type: "plain_text", text: "Approve" },
          value: encodeCardValue(valueFor(item)),
        },
        {
          type: "button",
          action_id: "factory.open",
          text: { type: "plain_text", text: "Open in the factory" },
          url,
        },
      ],
    });
  } else {
    blocks.push(
      {
        type: "section",
        text: { type: "mrkdwn", text: `Decide on the web: ${escapeMrkdwn(mode.why)}.` },
      },
      {
        type: "actions",
        block_id: "factory.approval",
        elements: [
          {
            type: "button",
            action_id: "factory.open",
            text: { type: "plain_text", text: "Open in the factory" },
            url,
          },
        ],
      },
    );
  }
  return { text: `Approval needed: ${escapeMrkdwn(title)}`, blocks };
}

/** What a card becomes once a Slack decision was accepted. */
export function decidedCard(title: string, approver: { slackUser: string }, url: string): Card {
  const text = `Approved by <@${approver.slackUser}>`;
  return {
    text: `${text}: ${escapeMrkdwn(clip(title, 140))}`,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `${text}: *${escapeMrkdwn(clip(title, 140))}*\n<${url}|Open in the factory>`,
        },
      },
    ],
  };
}
