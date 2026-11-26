import {
  DAY_MS,
  date,
  ignored,
  malformed,
  object,
  observe,
  refuse,
  signedAdapter,
  string,
} from "./signature.ts";

export const pagerDutyAdapter = signedAdapter({
  provider: "pagerduty",
  types: ["pagerduty.incident_triggered"],
  signatureHeader: "x-pagerduty-signature",
  mode: "pagerduty",
  relay: true,
  maxAgeMs: DAY_MS,
  inspect(body) {
    const event = object(body.event);
    const occurredAt = date(event?.occurred_at);
    if (occurredAt === undefined) return refuse("stale", "Missing or invalid PagerDuty event time");
    const eventKey = string(event?.id);
    return { occurredAt, ...(eventKey === undefined ? {} : { eventKey }) };
  },
  parse(body, delivery) {
    const event = object(body.event);
    if (event?.event_type !== "incident.triggered") return ignored();
    const incident = object(event.data);
    const externalId = string(incident?.id);
    const title = string(incident?.title);
    if (!externalId || !title) return malformed("Missing PagerDuty incident or title");
    const url = string(incident?.html_url);
    const description = string(incident?.description);
    const service = string(object(incident?.service)?.id);
    return {
      ok: true,
      observations: [
        observe(delivery, {
          type: "pagerduty.incident_triggered",
          externalId,
          title,
          ...(url === undefined ? {} : { url }),
          ...(description === undefined ? {} : { body: description }),
          fields: { eventType: event.event_type, ...(service === undefined ? {} : { service }) },
        }),
      ],
    };
  },
});
