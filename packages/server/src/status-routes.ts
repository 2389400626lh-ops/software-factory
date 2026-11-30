import type { Env, Hono } from "hono";

export const PUBLIC_STATUS_PATH = "/status";
export const OPERATOR_STATUS_PATH = "/api/v0/operator/status";

const OBJECTIVES = {
  controlPlane: { targetPermille: 999, minSamples: 1000 },
  workerClaim: { targetPermille: 990, minSamples: 100 },
  relayDelivery: { targetPermille: 990, minSamples: 100 },
} as const;
const COMPONENTS = ["controlPlane", "workerClaim", "relayDelivery"] as const;
const WINDOW_MS = 30 * 86_400_000;

export type SloComponent = (typeof COMPONENTS)[number];
export type ComponentState = "operational" | "degraded" | "outage" | "unknown";
export type SloObservation = { at: number } & (
  | {
      component: "controlPlane";
      validAuthenticated: boolean;
      outcome: "success" | "failure" | "timeout";
    }
  | {
      component: "workerClaim";
      eligible: boolean;
      capacity: "free" | "full" | "dependency_outage";
      leasedAt?: number;
    }
  | {
      component: "relayDelivery";
      accepted: boolean;
      coordinator: "healthy" | "customer_offline" | "dependency_outage";
      deliveredAt?: number;
    }
);

type Exclusion =
  | "invalidOrUnauthenticated"
  | "ineligible"
  | "noCapacity"
  | "notAccepted"
  | "customerOffline"
  | "pending";
type Classification = "success" | "failure" | Exclusion;
export type SloMetric = {
  status: Exclude<ComponentState, "outage">;
  windowStart: string;
  windowEnd: string;
  target: number;
  minSamples: number;
  denominator: number;
  successful: number;
  failed: number;
  ratio: number | null;
  exclusions: Record<Exclusion, number>;
  errorBudget: { allowedFailures: number; remainingFailures: number } | null;
};
export type SloMetrics = Record<SloComponent, SloMetric>;

function classifyLatency(
  at: number,
  completedAt: number | undefined,
  limitMs: number,
  now: number,
): Classification {
  if (completedAt !== undefined && completedAt >= at && completedAt <= now) {
    return completedAt - at <= limitMs ? "success" : "failure";
  }
  return now - at >= limitMs ? "failure" : "pending";
}

function classify(observation: SloObservation, now: number): Classification {
  switch (observation.component) {
    case "controlPlane":
      if (!observation.validAuthenticated) return "invalidOrUnauthenticated";
      return observation.outcome === "success" ? "success" : "failure";
    case "workerClaim":
      if (!observation.eligible) return "ineligible";
      if (observation.capacity === "full") return "noCapacity";
      if (observation.capacity === "dependency_outage") return "failure";
      return classifyLatency(observation.at, observation.leasedAt, 5_000, now);
    case "relayDelivery":
      if (!observation.accepted) return "notAccepted";
      if (observation.coordinator === "customer_offline") return "customerOffline";
      if (observation.coordinator === "dependency_outage") return "failure";
      return classifyLatency(observation.at, observation.deliveredAt, 60_000, now);
  }
}

export function evaluateSlos(
  observations: Iterable<SloObservation>,
  now: number,
  minimums: Partial<Record<SloComponent, number>> = {},
): SloMetrics {
  const windowStart = new Date(now - WINDOW_MS).toISOString();
  const windowEnd = new Date(now).toISOString();
  const initial = (component: SloComponent): SloMetric => {
    const objective = OBJECTIVES[component];
    const minSamples = minimums[component] ?? objective.minSamples;
    if (!Number.isSafeInteger(minSamples) || minSamples < 1)
      throw new Error("Invalid SLO minimum sample count");
    return {
      status: "unknown",
      windowStart,
      windowEnd,
      minSamples,
      target: objective.targetPermille / 1000,
      denominator: 0,
      successful: 0,
      failed: 0,
      ratio: null,
      errorBudget: null,
      exclusions: {
        invalidOrUnauthenticated: 0,
        ineligible: 0,
        noCapacity: 0,
        notAccepted: 0,
        customerOffline: 0,
        pending: 0,
      },
    };
  };
  const metrics = {
    controlPlane: initial("controlPlane"),
    workerClaim: initial("workerClaim"),
    relayDelivery: initial("relayDelivery"),
  };
  for (const observation of observations) {
    if (
      !Number.isFinite(observation.at) ||
      observation.at < now - WINDOW_MS ||
      observation.at > now
    )
      continue;
    const metric = metrics[observation.component];
    const classification = classify(observation, now);
    if (classification === "success") metric.successful++;
    else if (classification === "failure") metric.failed++;
    else metric.exclusions[classification]++;
  }
  for (const component of COMPONENTS) {
    const metric = metrics[component];
    metric.denominator = metric.successful + metric.failed;
    if (metric.denominator < metric.minSamples) continue;
    const targetPermille = OBJECTIVES[component].targetPermille;
    const allowedFailures = Math.floor((metric.denominator * (1000 - targetPermille)) / 1000);
    metric.ratio = metric.successful / metric.denominator;
    metric.errorBudget = { allowedFailures, remainingFailures: allowedFailures - metric.failed };
    metric.status = metric.failed <= allowedFailures ? "operational" : "degraded";
  }
  return metrics;
}

export type SignedIncidentRecord = Readonly<{
  incidentId: string;
  /** Canonical signed incident payload. */
  payload: string;
  keyId: string;
  signature: string;
}>;

export type StatusRoutesOptions = {
  /** Region must be a deployment region label. Outages come from confirmed operational signals. */
  readStatus(): Promise<{
    region: string;
    observedAt: number;
    observations: Iterable<SloObservation>;
    outages?: readonly SloComponent[];
  }>;
  /** Use deployment operator authorization. Ordinary team membership does not grant access. */
  authorizeOperator(request: Request): Promise<boolean>;
  /** Use a trusted incident journal that serves signed records. */
  readOperator(): Promise<{
    queueDepths: Readonly<Record<string, number>>;
    incidents: readonly SignedIncidentRecord[];
  }>;
  cacheTtlMs?: number;
  minimums?: Partial<Record<SloComponent, number>>;
};

export function statusRoutes<E extends Env>(app: Hono<E>, options: StatusRoutesOptions): void {
  async function snapshot() {
    const { region, observedAt, observations, outages } = await options.readStatus();
    const slos = evaluateSlos(observations, observedAt, options.minimums);
    const state = (component: SloComponent): ComponentState =>
      outages?.includes(component) ? "outage" : slos[component].status;
    return {
      slos,
      publicStatus: {
        region,
        observedAt: new Date(observedAt).toISOString(),
        components: {
          controlPlane: state("controlPlane"),
          workerClaim: state("workerClaim"),
          relayDelivery: state("relayDelivery"),
        },
      },
    };
  }

  const ttl = options.cacheTtlMs ?? 10_000;
  let cached: { until: number; value: ReturnType<typeof snapshot> } | undefined;
  app.get(PUBLIC_STATUS_PATH, async (c) => {
    const time = performance.now();
    if (!cached || time >= cached.until) cached = { until: time + ttl, value: snapshot() };
    const current = cached;
    try {
      return c.json((await current.value).publicStatus);
    } catch (error) {
      if (cached === current) cached = undefined;
      throw error;
    }
  });
  app.get(OPERATOR_STATUS_PATH, async (c) => {
    c.header("Cache-Control", "no-store");
    if (!(await options.authorizeOperator(c.req.raw)))
      return c.json({ error: "unauthorized" }, 401);
    const [{ slos, publicStatus }, { queueDepths, incidents }] = await Promise.all([
      snapshot(),
      options.readOperator(),
    ]);
    return c.json({ ...publicStatus, slos, queueDepths, incidents });
  });
}
