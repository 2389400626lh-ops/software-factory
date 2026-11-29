// Synthetic. Socket Mode envelopes built from Slack's public documentation, read 2026-11-27:
// https://docs.slack.dev/apis/events-api/using-socket-mode/ (envelope_id, type, payload,
// accepts_response_payload), https://docs.slack.dev/interactivity/implementing-slash-commands/
// (slash command fields), https://docs.slack.dev/reference/events/app_mention/ and
// https://docs.slack.dev/reference/interaction-payloads/block_actions-payload/. Not recorded from
// a live workspace; every id is fake.
import type { Envelope } from "../src/index.ts";

export const TEAM = "T0ACME42";
export const PRIYA = "U0PRIYA7";
export const DEV = "U0DEV42";
export const SAM = "U0SAM99";
export const STRANGER = "U0NOBODY1";
export const CHANNEL = "C0FACTORY";

let envelopes = 0;
const nextEnvelopeId = () => `test-envelope-${++envelopes}`;

export function slashCommand(
  user: string,
  text: string,
  options: {
    envelopeId?: string;
    triggerId?: string;
    acceptsResponse?: boolean;
    team?: string;
  } = {},
): Envelope {
  return {
    envelope_id: options.envelopeId ?? nextEnvelopeId(),
    type: "slash_commands",
    accepts_response_payload: options.acceptsResponse ?? true,
    payload: {
      token: "test-token-deprecated-verification",
      team_id: options.team ?? TEAM,
      team_domain: "acme-test",
      channel_id: CHANNEL,
      channel_name: "factory",
      user_id: user,
      user_name: user.toLowerCase(),
      command: "/factory",
      text,
      api_app_id: "ATEST01",
      is_enterprise_install: "false",
      response_url: "https://hooks.slack.invalid/commands/test",
      trigger_id: options.triggerId ?? `1000.2000.${user}.${text.length}`,
    },
  };
}

export function appMention(user: string, text: string, eventId = "Ev0TEST01"): Envelope {
  return {
    envelope_id: nextEnvelopeId(),
    type: "events_api",
    accepts_response_payload: false,
    payload: {
      token: "test-token-deprecated-verification",
      team_id: TEAM,
      api_app_id: "ATEST01",
      type: "event_callback",
      event_id: eventId,
      event_time: 1795600000,
      event: {
        type: "app_mention",
        user,
        text: `<@U0FACTORY> ${text}`,
        ts: "1795600000.000100",
        channel: CHANNEL,
        event_ts: "1795600000.000100",
      },
    },
  };
}

export function approveClick(
  user: string,
  value: string,
  options: { actionTs?: string; team?: string; messageTs?: string; channel?: string } = {},
): Envelope {
  const team = options.team ?? TEAM;
  const channel = options.channel ?? CHANNEL;
  return {
    envelope_id: nextEnvelopeId(),
    type: "interactive",
    accepts_response_payload: false,
    payload: {
      type: "block_actions",
      user: { id: user, username: user.toLowerCase(), team_id: team },
      api_app_id: "ATEST01",
      token: "test-token-deprecated-verification",
      container: {
        type: "message",
        message_ts: options.messageTs ?? "1795600000.000001",
        channel_id: channel,
        is_ephemeral: false,
      },
      trigger_id: `1000.3000.${user}`,
      team: { id: team, domain: "acme-test" },
      channel: { id: channel, name: "factory" },
      response_url: "https://hooks.slack.invalid/actions/test",
      actions: [
        {
          action_id: "factory.approve",
          block_id: "factory.approval",
          text: { type: "plain_text", text: "Approve" },
          value,
          style: "primary",
          type: "button",
          action_ts: options.actionTs ?? "1795600001.000001",
        },
      ],
    },
  };
}
