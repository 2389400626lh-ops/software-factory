import { createHmac } from "node:crypto";
import type { Admission, IntakeEventReceivedPayload, Principal } from "@agentrail/contracts";
import {
  type Coordinator,
  type DirectoryView,
  durationMs,
  type Result,
  type WorkItemRequest,
  workItemIdFor,
} from "@agentrail/workflow";
import type {
  AdapterReply,
  InboundDelivery,
  IntakeObservation,
  ParseResult,
  SourceSecrets,
  VerifiedDelivery,
  VerifyResult,
} from "../contract.ts";
import { renderDedupeKey } from "../dedupe.ts";
import { repository } from "../github.ts";
import type { WorkSourceConfig } from "../sources.ts";
import type { CelEvaluator } from "../work.ts";
import type { PushAdmission, PushAdmissionStore } from "./admission.ts";
import { linearAdapter } from "./linear.ts";
import { pagerDutyAdapter } from "./pagerduty.ts";
import { sentryAdapter } from "./sentry.ts";
import { type AuthenticationResult, type PushAdapter, refuse, string } from "./signature.ts";
import { slackAdapter } from "./slack.ts";

type RequesterDirectory = Pick<DirectoryView, "resolve" | "roles">;
type PushCoordinator = Pick<Coordinator, "recordIntake" | "submitWorkItem">;
const identifier = /^[a-z][a-z0-9_]{0,62}$/;
const workflowRef = /^([a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?)(?:@[1-9][0-9]*)?$/;

const providers = [
  { adapter: sentryAdapter, fields: ["project"] },
  { adapter: pagerDutyAdapter, fields: ["service"] },
  { adapter: linearAdapter, fields: ["assignee", "team", "labels"] },
  { adapter: slackAdapter, fields: ["team", "channel", "command", "transport"] },
];
type Provider = { adapter: PushAdapter; fields: readonly string[] };
const providerFor = (type: string): Provider | undefined =>
  providers.find(({ adapter }) => adapter.types.includes(type));
/** An injected adapter keeps the filter fields of the built-in adapter for its provider. */
const injectedProvider = (adapter: PushAdapter): Provider => ({
  adapter,
  fields: providers.find((entry) => entry.adapter.provider === adapter.provider)?.fields ?? [],
});

type Source = {
  type: string;
  adapter: PushAdapter;
  workflow: string;
  workflowName: string;
  socket: boolean;
  repo: string | undefined;
  maxAgeMs: number | undefined;
  when: string | undefined;
  predicates: [string, string][];
  labels: string[];
  dedupeKey: string | undefined;
  ignoreBots: boolean;
  onRejected: NonNullable<Admission["on_rejected"]>;
};

export type PushIntakeOptions = {
  sources: readonly WorkSourceConfig[];
  sourceSecrets?: readonly SourceSecrets[];
  admission?: Admission;
  cel?: CelEvaluator;
  /**
   * Adapters by source id, in place of the built-in adapter for that source's type. Without
   * one, a source uses the built-in adapter, as before. Sources whose adapter is injected may
   * share an id, one per event type: one signed route and signing secret then carries all of
   * the adapter's events, each type with its own workflow and filters. A Linear app source uses
   * `createLinearSessionAdapter` from `@agentrail/linear`, for `linear.agent_session_created`
   * and `linear.agent_session_prompted`, so webhook and polled sessions share delivery ids and
   * the session is the work item's external id.
   */
  adapters?: Readonly<Record<string, PushAdapter>>;
};

export type PushMatch =
  | { record: IntakeEventReceivedPayload; request?: never; onRejected?: Admission["on_rejected"] }
  | { record: IntakeEventReceivedPayload; request: WorkItemRequest; onRejected?: never };

type DeliveryResult =
  | Result<{ matches: PushMatch[]; reply?: AdapterReply }>
  | { ok: false; error: { code: string; message: string }; authenticated: boolean };

function refusedDelivery(
  { code, message }: { code: string; message: string },
  authenticated: boolean,
): DeliveryResult {
  return { ok: false, error: { code, message }, authenticated };
}

function compile(source: WorkSourceConfig, provider: Provider, options: PushIntakeOptions): Source {
  const workflowName = workflowRef.exec(source.workflow)?.[1];
  if (!workflowName) throw Error("needs a workflow (name or name@version)");
  const filter = source.filter ?? {};
  const { adapter, fields } = provider;
  const unknown = Object.keys(filter).filter((key) => !["repo", "maxAge", ...fields].includes(key));
  if (unknown.length) throw Error(`unknown filter fields (${unknown.join(", ")})`);
  const { repo, maxAge, transport, labels, ...select } = filter;
  const socket = adapter.provider === "slack" && transport !== "webhook";
  if (transport !== undefined && transport !== "socket_mode" && transport !== "webhook")
    throw Error("transport must be socket_mode or webhook");
  const maxAgeMs = durationMs(string(maxAge));
  if (maxAge !== undefined && !Number.isSafeInteger(maxAgeMs))
    throw Error("maxAge must be a positive duration such as 10m or 24h");
  if (socket && maxAge !== undefined) throw Error("maxAge requires webhook delivery");
  if (source.type === "linear.issue_assigned" && !string(select.assignee))
    throw Error("linear.issue_assigned needs the app user ID in filter.assignee");
  if (labels !== undefined && (!Array.isArray(labels) || !labels.length || !labels.every(string)))
    throw Error("labels must be a nonempty list of strings");
  const predicates: [string, string][] = [];
  for (const [key, value] of Object.entries(select)) {
    const expected = string(value);
    if (expected === undefined) throw Error(`${key} must be a nonempty string`);
    predicates.push([key, expected]);
  }

  const admission = { ...options.admission, ...source.admission };
  const dedupeKey = admission.dedupe_key;
  if (!options.cel && (source.when !== undefined || dedupeKey?.includes("{{")))
    throw Error("when and dedupe_key templates need a CEL evaluator");
  return {
    type: source.type,
    adapter,
    workflow: source.workflow,
    workflowName,
    socket,
    repo: repo === undefined ? undefined : repository(repo),
    maxAgeMs: maxAgeMs ?? adapter.defaultMaxAgeMs,
    when: source.when,
    predicates,
    labels: (labels as string[] | undefined)?.map((label) => label.toLowerCase()) ?? [],
    dedupeKey,
    ignoreBots: admission.ignore_bots ?? true,
    onRejected: admission.on_rejected ?? "record_only",
  };
}

function requesterFor(
  observation: IntakeObservation,
  directory: RequesterDirectory,
): Principal | undefined {
  const { provider } = observation.source;
  if (provider === "sentry" || provider === "pagerduty") return { kind: "system", id: provider };
  const actor = observation.actor;
  if (actor?.bot || actor?.identity?.kind !== provider) return undefined;
  const principal = directory.resolve(actor.identity);
  return principal.kind === "user" ? principal : undefined;
}

function acceptsProof(source: Source, auth: IntakeObservation["source"]["auth"]): boolean {
  if (source.socket) return auth === "connection";
  return auth === "signature" || (auth === "poll" && source.adapter.provider === "linear");
}

function compileSecrets(
  configs: readonly SourceSecrets[],
  byId: ReadonlyMap<string, Source>,
  errors: string[],
) {
  const byRoute = new Map<string, SourceSecrets>();
  const used = new Map<string, string>();
  for (const { sourceId, secrets } of configs) {
    if (!byId.has(sourceId)) {
      errors.push(`source ${sourceId}: signing secrets need a configured push source`);
      continue;
    }
    if (byRoute.has(sourceId) || !secrets.length || secrets.some((secret) => !secret.length)) {
      errors.push(`source ${sourceId}: expected one nonempty signing secret set`);
      continue;
    }
    for (const secret of secrets) {
      // Equivalent HMAC keys can have different byte representations (for example zero padding).
      const credential = createHmac("sha256", secret)
        .update("agentrail.push.source-credential")
        .digest("hex");
      const previous = used.get(credential);
      if (previous !== undefined && previous !== sourceId)
        errors.push(`sources ${previous} and ${sourceId} share a signing secret`);
      else used.set(credential, sourceId);
    }
    byRoute.set(sourceId, { sourceId, secrets: [...new Set(secrets)] });
  }
  return byRoute;
}

/** Compiles the push sources in factory.yaml for the webhook, relay and Socket Mode transports. */
export function createPushIntake(options: PushIntakeOptions) {
  /** The route's transport facts: the first source compiled for each id. */
  const byId = new Map<string, Source>();
  /** Each source by id and type. Only an injected adapter's id has more than one. */
  const byType = new Map<string, Source>();
  const typeKey = (id: string, type: string) => JSON.stringify([id, type]);
  const errors: string[] = [];
  const seen = new Set<string>();
  const adapters = options.adapters ?? {};
  for (const id of Object.keys(adapters))
    if (!options.sources.some((config) => config.id === id))
      errors.push(`source ${id}: an injected adapter needs a configured push source`);
  for (const config of options.sources) {
    const injected =
      config.id !== undefined && Object.hasOwn(adapters, config.id)
        ? adapters[config.id]
        : undefined;
    const provider = injected
      ? injected.types.includes(config.type)
        ? injectedProvider(injected)
        : undefined
      : providerFor(config.type);
    const sharesRoute =
      injected !== undefined &&
      config.id !== undefined &&
      byId.has(config.id) &&
      !byType.has(typeKey(config.id, config.type));
    if (config.id && seen.has(config.id) && !sharesRoute && (provider || byId.has(config.id))) {
      errors.push(`source ${config.id}: duplicate id`);
      continue;
    }
    if (config.id) seen.add(config.id);
    if (!provider) {
      if (
        injected ||
        providers.some(({ adapter }) => config.type.startsWith(`${adapter.provider}.`))
      )
        errors.push(
          `source ${config.id ?? config.type}: unsupported push source type ${config.type}`,
        );
      continue;
    }
    if (!config.id || !identifier.test(config.id)) {
      errors.push(`source ${config.id ?? config.type}: push sources need a snake_case id`);
      continue;
    }
    try {
      const source = compile(config, provider, options);
      const route = byId.get(config.id);
      if (route && (route.maxAgeMs !== source.maxAgeMs || route.socket !== source.socket))
        throw Error("sources sharing an id need the same maxAge and transport");
      if (!route) byId.set(config.id, source);
      byType.set(typeKey(config.id, config.type), source);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      errors.push(`source ${config.id}: ${error.message}`);
    }
  }
  const sourceSecrets = compileSecrets(options.sourceSecrets ?? [], byId, errors);
  if (errors.length) return { ok: false as const, error: errors };

  function authenticate(delivery: InboundDelivery): AuthenticationResult {
    const source = byId.get(delivery.sourceId);
    const secrets = sourceSecrets.get(delivery.sourceId);
    if (!source || source.socket || !secrets)
      return refuse("unsupported", "No webhook signing credentials for this route");
    return source.adapter.authenticate(delivery, secrets);
  }

  function freshness(delivery: VerifiedDelivery, now: number) {
    const source = byId.get(delivery.sourceId);
    return source?.adapter.freshness(delivery, now, source.maxAgeMs);
  }

  function verify(delivery: InboundDelivery, now: number): VerifyResult {
    const verified = authenticate(delivery);
    return verified.ok ? (freshness(verified.delivery, now) ?? verified) : verified;
  }

  function parse(delivery: VerifiedDelivery): ParseResult {
    const source = byId.get(delivery.sourceId);
    if (!source || !acceptsProof(source, delivery.auth))
      return { ok: false, code: "unsupported_event", message: "No source for this delivery proof" };
    return source.adapter.parse(delivery);
  }

  function match(observation: IntakeObservation, directory: RequesterDirectory): PushMatch {
    const { id, provider, auth } = observation.source;
    const { deliveryId, type, externalId, title, body, url, labels } = observation;
    const base = { deliveryId, sourceId: id, sourceType: type, externalId };
    const route = byId.get(id);
    const source = byType.get(typeKey(id, type));
    const ignore = (reason: string): PushMatch => ({
      record: { ...base, outcome: "ignored", reason },
    });
    const reject = (reason: string): PushMatch => ({
      record: { ...base, outcome: "rejected", reason },
      ...(route ? { onRejected: (source ?? route).onRejected } : {}),
    });
    if (!route) return ignore("no_source_matched");
    if (route.adapter.provider !== provider || !deliveryId.startsWith(`${id}:`))
      return reject("source_mismatch");
    if (!acceptsProof(route, auth)) return reject("transport_mismatch");
    if (!source) return ignore("type_mismatch");

    const fields = observation.fields;
    if (
      source.predicates.some(([key, expected]) => fields[key] !== expected) ||
      (source.labels.length &&
        !labels?.some((label) => source.labels.includes(label.toLowerCase())))
    )
      return ignore("filter_mismatch");

    const requester = requesterFor(observation, directory);
    const repo = source.repo ?? observation.repo;
    const bindings = {
      event: { ...fields, type, source: id, externalId },
      work: {
        source: type,
        requester: requester?.id ?? "",
        repo: repo ?? "",
        labels: labels ?? [],
        params: {},
      },
    };
    const evaluate = (expression: string) => {
      const result = options.cel?.(expression, bindings);
      if (!result?.ok) throw Error("Intake CEL evaluation failed");
      return result.value;
    };
    try {
      if (source.when !== undefined && evaluate(source.when) !== true) return ignore("when_false");
    } catch {
      return reject("when_error");
    }

    if (observation.actor?.bot && source.ignoreBots) return ignore("requester_is_bot");
    if (
      !requester ||
      (requester.kind === "user" && !directory.roles(requester).includes("requester"))
    )
      return reject("requester_not_admitted");

    let dedupeKey = deliveryId;
    try {
      if (source.dedupeKey !== undefined)
        dedupeKey = `${id}:_template:${renderDedupeKey(source.dedupeKey, evaluate)}`;
    } catch {
      return reject("dedupe_key_error");
    }
    return {
      record: {
        ...base,
        outcome: "matched",
        reason: "source_matched",
        workflow: source.workflowName,
        workItemId: workItemIdFor(dedupeKey),
      },
      request: {
        source: { type, externalId, deliveryId, ...(url === undefined ? {} : { url }) },
        title,
        ...(body === undefined ? {} : { body }),
        requester,
        ...(repo === undefined ? {} : { repo }),
        ...(labels === undefined ? {} : { labels }),
        workflow: source.workflow,
        dedupeKey,
      },
    };
  }

  async function apply(
    admission: PushAdmission,
    coordinator: PushCoordinator,
    store: PushAdmissionStore,
  ): Promise<Result<PushMatch>> {
    const { match, completed } = admission;
    if (completed) return { ok: true, value: match };
    const recorded = await coordinator.recordIntake(match.record);
    if (!recorded.ok) return recorded;
    if (match.request) {
      const submitted = await coordinator.submitWorkItem(match.request);
      if (!submitted.ok) return submitted;
    }
    store.complete(match.record.deliveryId);
    return { ok: true, value: match };
  }

  /** Persists the decision before publishing it, including observations from Socket Mode. */
  async function recordAndSubmit(
    observation: IntakeObservation,
    directory: RequesterDirectory,
    coordinator: PushCoordinator,
    store: PushAdmissionStore,
    eventTime = observation.occurredAt ? Date.parse(observation.occurredAt) : undefined,
  ): Promise<Result<PushMatch>> {
    const existing = store.get(observation.deliveryId);
    if (existing) {
      const { id, provider, auth } = observation.source;
      const source = byId.get(id);
      if (
        !source ||
        source.adapter.provider !== provider ||
        !acceptsProof(source, auth) ||
        existing.match.record.sourceId !== id ||
        existing.match.record.sourceType !== observation.type
      ) {
        return {
          ok: false,
          error: {
            code: "source_mismatch",
            message: "Delivery proof does not match the persisted admission",
          },
        };
      }
      return apply(existing, coordinator, store);
    }
    return apply(store.commit(match(observation, directory), eventTime), coordinator, store);
  }

  /** Replays durable decisions without a provider retry, directory lookup or clock check. */
  async function resumePending(
    coordinator: PushCoordinator,
    store: PushAdmissionStore,
  ): Promise<Result<void>> {
    let result: Result<void> = { ok: true, value: undefined };
    for (const match of store.pending()) {
      const resumed = await apply({ match, completed: false }, coordinator, store);
      if (!resumed.ok) result = resumed;
    }
    return result;
  }

  /** A signed retry can finish a saved decision after the freshness window. */
  async function processDelivery(
    delivery: InboundDelivery,
    now: number,
    directory: RequesterDirectory | (() => RequesterDirectory | Promise<RequesterDirectory>),
    coordinator: PushCoordinator,
    store: PushAdmissionStore,
  ): Promise<DeliveryResult> {
    const verified = authenticate(delivery);
    if (!verified.ok) return refusedDelivery(verified, verified.authenticated === true);
    store.prune(now, (id) => byId.get(id)?.maxAgeMs);
    const parsed = parse(verified.delivery);
    if (!parsed.ok) return refusedDelivery(parsed, true);

    if (
      !parsed.observations.length ||
      parsed.observations.some((event) => !store.get(event.deliveryId))
    ) {
      const stale = freshness(verified.delivery, now);
      if (stale) return refusedDelivery(stale, true);
    }
    const matches: PushMatch[] = [];
    let resolved: RequesterDirectory | undefined;
    for (const observation of parsed.observations) {
      resolved ??= typeof directory === "function" ? await directory() : directory;
      const result = await recordAndSubmit(
        observation,
        resolved,
        coordinator,
        store,
        verified.delivery.occurredAt ?? verified.delivery.signedAt,
      );
      if (!result.ok) return result;
      matches.push(result.value);
    }
    return { ok: true, value: { matches, ...(parsed.reply ? { reply: parsed.reply } : {}) } };
  }

  return {
    ok: true as const,
    value: { verify, parse, match, recordAndSubmit, processDelivery, resumePending },
  };
}
