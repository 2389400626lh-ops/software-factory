// Synthetic. Read 2026-11-25: https://docs.pagerduty.com/developer/webhooks-overview
// https://docs.pagerduty.com/developer/verifying-webhook-signatures
export const pagerduty = {
  event: {
    id: "ea100000-1234-5678-9000-000000000001",
    event_type: "incident.triggered",
    resource_type: "incident",
    occurred_at: "2026-11-25T08:59:30Z",
    data: {
      id: "PTEST01",
      type: "incident",
      title: "Checkout latency",
      html_url: "https://pagerduty.example/incidents/PTEST01",
      service: { id: "PTEST02", type: "service_reference" },
    },
  },
};
