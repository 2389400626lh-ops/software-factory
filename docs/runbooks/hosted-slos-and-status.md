# Hosted beta SLOs and status

The hosted SRE on-call owns collection, alerting and regional status. The incident commander (IC) approves outage declarations and customer updates. See [ADR-0024](../decisions/0024-hosted-beta-architecture.md#p3-37--metering-and-operations) and the [incident runbook](hosted-incident-response.md).

| Component | Rolling 30-day objective | Measure once per operation | Exclusions |
| --- | --- | --- | --- |
| Control plane | 99.9%, minimum 1,000 samples | From edge receipt of a valid authenticated request to its terminal result. Service timeouts and 5xx are failures. | Invalid or unauthenticated requests. |
| Worker claims | 99%, minimum 100 samples | From claim eligibility with free matching capacity to a durable lease within 5 s. Dependency outages count as failures for eligible claims. | Ineligible claims, genuine capacity saturation and unresolved claims still within the 5 s deadline. |
| Relay delivery | 99%, minimum 100 samples | From accepted ingress to durable delivery at a healthy coordinator within 60 s. Dependency outages count as failures. | Unaccepted ingress, explicitly customer-offline coordinators and unresolved deliveries still within the 60 s deadline. |

## Collection and queries

Join edge, worker and relay samples to terminal evidence using the request, claim or delivery identity within its scope. Persist one normalized observation per operation, including the original eligibility and dependency state. Keep timeout evidence when no terminal callback arrives. Track late completion on the same observation. Record probe and collector health outside the SLO denominator. Evaluate each region independently with a single UTC observation time. [Evaluator and route handlers](../../packages/server/src/status-routes.ts)

Run the same query for 30 d, 1 h, 5 min, 6 h and 30 min. The following SQL assumes a monitoring view of the evaluator's per-observation classifications. Recompute pending classifications at the query timestamp so expired deadlines enter the denominator.

```sql
SELECT region, component,
       count(*) FILTER (WHERE classification IN ('success', 'failure')) AS denominator,
       count(*) FILTER (WHERE classification = 'success') AS successful,
       count(*) FILTER (WHERE classification = 'failure') AS failed,
       count(*) FILTER (WHERE classification = 'pending') AS pending
FROM classified_slo_observations
WHERE started_at >= :observed_at - CAST(:window AS interval)
  AND started_at <= :observed_at
GROUP BY region, component;
```

Query counts for each exclusion reason with the same bounds. Allowed failures are the floor of `denominator × (1 − objective)`. Remaining failures subtract observed failures from that allowance. Below the minimum, publish `unknown` and page on missing telemetry separately. When samples suffice, publish `operational` if the objective is met and `degraded` if it is missed. A confirmed active outage overrides either state.

## Probes, alerts and publication

- Run minute-by-minute probes from two independent locations per pilot region. Use a dedicated synthetic tenant and device to submit a valid authenticated read, claim against reserved capacity, and deliver a signed synthetic relay event to a healthy coordinator. Verify durable lease and relay receipt, and clean up synthetic work.
- Page the SRE on-call after three consecutive failures from both probe locations or five minutes without fresh collection. Page when burn exceeds 14.4× in both the 1 h and 5 min windows or 6× in both the 6 h and 30 min windows. Burn is the window failure ratio divided by the objective's permitted failure ratio. Open a tracking incident when the rolling budget reaches zero. Use probes and sample counts to interpret low-volume regions.
- Before pilot, provision an independently hosted status page with separate DNS, hosting and operator access. Feed it allowlisted `GET /status` data with component state, region and observation time. Detect stale feeds and display `unknown` after five minutes without a fresh observation. Test manual updates with the control plane unavailable.
- Restrict `GET /api/v0/operator/status` to deployment operators. Use its denominators, exclusions, queue depths, budgets and signed incident records during triage. Verify operator denial using a customer credential and check public output for fixed fields before publishing.
