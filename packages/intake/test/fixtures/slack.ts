// Synthetic. Read 2026-11-25: https://docs.slack.dev/interactivity/implementing-slash-commands/
// https://docs.slack.dev/authentication/verifying-requests-from-slack/
// https://docs.slack.dev/apis/events-api/using-socket-mode/
// https://docs.slack.dev/reference/events/app_mention/
export const slackCommand = {
  team_id: "TTEST01",
  channel_id: "CTEST01",
  user_id: "UTEST01",
  command: "/factory",
  text: "Fix café checkout",
  trigger_id: "1000.2000.test",
};
export const slack = new URLSearchParams(slackCommand).toString();
export const slackMention = {
  type: "event_callback",
  team_id: slackCommand.team_id,
  event_id: "EvTEST01",
  event_time: 1795597170,
  event: {
    type: "app_mention",
    ts: "1795597170.000001",
    channel: slackCommand.channel_id,
    user: slackCommand.user_id,
    text: "<@UTEST02> Fix checkout",
  },
};
