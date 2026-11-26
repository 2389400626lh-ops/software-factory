import {
  DAY_MS,
  date,
  epochSeconds,
  ignored,
  malformed,
  object,
  observe,
  type Payload,
  refuse,
  signedAdapter,
  string,
} from "./signature.ts";

function resource(body: Payload) {
  const data = object(body.data);
  if (object(data?.issue)) return "issue";
  if (object(data?.metric_alert)) return "metric_alert";
  if (object(data?.event)) {
    if (body.action === "triggered") return "event_alert";
    if (body.action === "created") return "error";
  }
}

export const sentryAdapter = signedAdapter({
  provider: "sentry",
  types: ["sentry.issue_alert", "sentry.issue_created"],
  signatureHeader: "sentry-hook-signature",
  relay: true,
  maxAgeMs: DAY_MS,
  inspect(body) {
    const action = string(body.action);
    if (!action) return refuse("unsupported", "Missing Sentry action");
    const kind = resource(body);
    const data = object(body.data);
    const issue = object(data?.issue);
    const event = object(data?.event);
    const id = string(event?.event_id) ?? string(issue?.id);
    // Issue creation uses firstSeen. An event alert/error carries datetime or epoch seconds.
    const occurredAt =
      date(event?.datetime) ??
      epochSeconds(event?.timestamp) ??
      (action === "created" ? date(issue?.firstSeen) : undefined);
    if (
      occurredAt === undefined &&
      (event?.datetime !== undefined ||
        event?.timestamp !== undefined ||
        (action === "created" && issue?.firstSeen !== undefined))
    )
      return refuse("stale", "Invalid Sentry event time");
    return {
      ...(kind === undefined ? {} : { resource: kind }),
      ...(id === undefined ? {} : { eventKey: `${id}:${action}` }),
      ...(occurredAt === undefined ? {} : { occurredAt }),
    };
  },
  parse(body, delivery) {
    const kind = resource(body);
    const data = object(body.data);
    const issue = object(data?.issue);
    const event = object(data?.event);
    const alert = kind === "event_alert";
    if (!alert && !(kind === "issue" && body.action === "created")) return ignored();
    const externalId = alert
      ? (string(event?.issue_id) ?? string(event?.event_id))
      : string(issue?.id);
    const title = string(alert ? event?.title : issue?.title);
    if (!externalId || !title) return malformed("Missing Sentry issue or title");
    const description = string(alert ? event?.message : object(issue?.metadata)?.value);
    const url = alert
      ? (string(event?.web_url) ?? string(event?.issue_url))
      : string(issue?.permalink);
    const projectId = event?.project;
    const project = Number.isSafeInteger(projectId)
      ? String(projectId)
      : (string(projectId) ?? string(object(issue?.project)?.slug));
    const rule = string(data?.triggered_rule);
    return {
      ok: true,
      observations: [
        observe(delivery, {
          type: alert ? "sentry.issue_alert" : "sentry.issue_created",
          externalId,
          title,
          ...(description === undefined ? {} : { body: description }),
          ...(url === undefined ? {} : { url }),
          fields: {
            action: String(body.action),
            ...(project === undefined ? {} : { project }),
            ...(rule === undefined ? {} : { rule }),
          },
        }),
      ],
    };
  },
});
