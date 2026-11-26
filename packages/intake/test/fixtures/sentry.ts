// Synthetic. Read 2026-11-25: https://docs.sentry.io/integrations/integration-platform/webhooks/issue-alerts/
export const sentry = {
  action: "triggered",
  data: {
    event: {
      event_id: "0123456789abcdef0123456789abcdef",
      issue_id: "5001",
      project: 42,
      datetime: "2026-11-25T08:59:30Z",
      title: "Checkout failed",
      message: "Payment service timed out",
      web_url: "https://sentry.example/issues/5001/",
    },
    triggered_rule: "Checkout errors",
  },
};
