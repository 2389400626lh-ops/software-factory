/**
 * Runners and Connections (thin placeholders on fixture data). The Connections placeholder is the
 * solo fixture demo's only (`ConnectionsRoute`); solo mode over the API and team mode use the real
 * screen.
 */
import type { PruneResourcesResponse, ResourcesResponse } from "@agentrail/contracts";
import { useCallback, useEffect, useState } from "react";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Card, CardContent, CardHeader } from "../components/ui/card.tsx";
import { toast } from "../components/ui/toaster.tsx";
import { useFactory, useOptionalFactory } from "../data/react.tsx";
import { plural } from "../lib/format.ts";

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${value >= 100 || idx === 0 ? Math.round(value) : value.toFixed(1)} ${units[idx]}`;
}

const POOLS = [
  {
    id: "laptop",
    detail: "Avery's laptop · default devcontainer · 4 CPU / 8 GB",
    leased: 1,
    total: 2,
    ok: true,
  },
  { id: "cloud", detail: "Hosted sandboxes · default runner", leased: 4, total: 4, ok: false },
  {
    id: "bench",
    detail: "mini-1, mini-2 · exclusive, pinned CPUs, fixed governor",
    leased: 1,
    total: 2,
    ok: true,
  },
];

export function RunnersScreen() {
  const client = useOptionalFactory()?.client;
  const [resources, setResources] = useState<ResourcesResponse | null>(null);
  const [resError, setResError] = useState<string | null>(null);
  const [loadingRes, setLoadingRes] = useState(false);
  const [pruning, setPruning] = useState<"dry" | "live" | null>(null);
  const [lastPrune, setLastPrune] = useState<PruneResourcesResponse | null>(null);

  const loadResources = useCallback(async () => {
    if (!client?.resources) return;
    setLoadingRes(true);
    setResError(null);
    const r = await client.resources.get();
    setLoadingRes(false);
    if (!r.ok) {
      setResError(r.error);
      return;
    }
    setResources(r.value);
  }, [client?.resources]);

  useEffect(() => {
    void loadResources();
  }, [loadResources]);

  const runPrune = async (dryRun: boolean, paths?: string[]) => {
    if (!client?.resources) return;
    setPruning(dryRun ? "dry" : "live");
    const r = await client.resources.prune({ dryRun, ...(paths ? { paths } : {}) });
    setPruning(null);
    if (!r.ok) {
      toast.error("Prune failed", { description: r.error });
      return;
    }
    setLastPrune(r.value);
    if (dryRun) {
      toast.info("Dry-run complete", {
        description: `Would prune ${plural(r.value.pruned.length, "worktree")} (${formatBytes(r.value.reclaimedBytes)}).`,
      });
    } else {
      toast.success("Worktrees pruned", {
        description: `Removed ${plural(r.value.pruned.length, "worktree")} and reclaimed ${formatBytes(r.value.reclaimedBytes)}.`,
      });
      await loadResources();
    }
  };

  const leased = POOLS.reduce((sum, pool) => sum + pool.leased, 0);
  const capacity = POOLS.reduce((sum, pool) => sum + pool.total, 0);
  const full = POOLS.filter((pool) => pool.leased >= pool.total);
  return (
    <div className="sf-page">
      <header className="sf-page__head">
        <h1>Runners</h1>
        <span className="sf-muted">Pools, CoW shared caches, and local worktree disk usage</span>
      </header>
      <section className="sf-ops-strip" aria-label="Runner capacity">
        <strong>
          {leased}/{capacity} runner slots leased
        </strong>
        {full.length > 0 && (
          <p className="sf-ops-detail">
            <strong className="sf-ops-warning">
              {full.map((pool) => `${pool.id} (${pool.leased}/${pool.total})`).join(", ")} at
              capacity.
            </strong>{" "}
            Route new runs to a pool with free slots or add capacity.
          </p>
        )}
      </section>
      <ul className="sf-cards">
        {POOLS.map((p) => (
          <li key={p.id}>
            <Card>
              <CardHeader
                title={<code>{p.id}</code>}
                description={p.detail}
                titleAs="h2"
                action={
                  <Badge tone={p.ok ? "success" : "warning"} dot>
                    {p.leased}/{p.total} leased
                  </Badge>
                }
              />
              <CardContent>
                <meter
                  className="sf-pool-meter"
                  data-full={p.leased >= p.total}
                  aria-label={`${p.id} utilization`}
                  value={p.leased}
                  max={p.total}
                />
              </CardContent>
            </Card>
          </li>
        ))}
      </ul>

      {client?.resources && (
        <section
          className="sf-stack"
          aria-label="Worktrees and disk resources"
          data-resources-panel
        >
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "0.75rem",
              marginTop: "1rem",
            }}
          >
            <div>
              <h2 style={{ margin: 0 }}>Worktrees &amp; CoW Shared Caches</h2>
              <p className="sf-muted" style={{ margin: "0.25rem 0 0" }}>
                Copy-on-write dependency caches speed up parallel worktrees; prune stale checkouts
                safely without touching active runs.
              </p>
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem" }}>
              <Button
                size="sm"
                variant="ghost"
                disabled={loadingRes || pruning !== null}
                onClick={() => void loadResources()}
              >
                {loadingRes ? "Scanning…" : "Rescan"}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={
                  loadingRes || pruning !== null || !resources || resources.staleWorktrees === 0
                }
                onClick={() => void runPrune(true)}
              >
                {pruning === "dry" ? "Checking…" : "Dry-run prune"}
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={
                  loadingRes || pruning !== null || !resources || resources.staleWorktrees === 0
                }
                onClick={() => void runPrune(false)}
              >
                {pruning === "live"
                  ? "Pruning…"
                  : `Prune stale (${resources?.staleWorktrees ?? 0})`}
              </Button>
            </div>
          </div>

          {resError && (
            <p role="alert" className="sf-ops-warning">
              Couldn't scan worktrees: {resError}
            </p>
          )}

          {resources && (
            <>
              <div className="sf-ops-strip">
                <strong>
                  {plural(resources.totalWorktrees, "worktree")} ·{" "}
                  {formatBytes(resources.totalBytes)} used
                </strong>
                {resources.staleWorktrees > 0 ? (
                  <p className="sf-ops-detail">
                    <strong className="sf-ops-warning">
                      {plural(resources.staleWorktrees, "stale worktree")}
                    </strong>{" "}
                    — {formatBytes(resources.reclaimableBytes)} reclaimable.
                  </p>
                ) : (
                  <p className="sf-ops-detail sf-muted">All worktrees are active or clean.</p>
                )}
              </div>

              {lastPrune && (
                <p className="sf-muted" role="status" data-prune-summary>
                  {lastPrune.dryRun ? "Dry-run: would prune " : "Pruned "}
                  {plural(lastPrune.pruned.length, "worktree")} (
                  {formatBytes(lastPrune.reclaimedBytes)}).
                  {lastPrune.skipped.length > 0 &&
                    ` Skipped ${plural(lastPrune.skipped.length, "active or main worktree")}.`}
                </p>
              )}

              {resources.sharedCaches.length > 0 && (
                <Card>
                  <CardHeader
                    title="CoW Shared Caches"
                    description="Declared in .factory/runners/*.yaml (APFS clonefile on macOS / reflink on Linux)"
                    titleAs="h3"
                  />
                  <CardContent>
                    <table className="sf-table">
                      <thead>
                        <tr>
                          <th scope="col">Cache path</th>
                          <th scope="col">Strategy</th>
                          <th scope="col">Status</th>
                          <th scope="col">Size</th>
                        </tr>
                      </thead>
                      <tbody>
                        {resources.sharedCaches.map((cache) => (
                          <tr key={cache.path}>
                            <td>
                              <code>{cache.path}</code>
                            </td>
                            <td>
                              <Badge tone="info">{cache.strategy}</Badge>
                            </td>
                            <td>
                              <Badge tone={cache.exists ? "success" : "neutral"}>
                                {cache.exists ? "ready" : "not seeded"}
                              </Badge>
                            </td>
                            <td className="sf-mono">{formatBytes(cache.sizeBytes)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </CardContent>
                </Card>
              )}

              <Card>
                <CardHeader title="Git Worktrees" description={resources.repoRoot} titleAs="h3" />
                <CardContent>
                  <div className="sf-scroll-x">
                    <table className="sf-table">
                      <thead>
                        <tr>
                          <th scope="col">Path</th>
                          <th scope="col">Branch</th>
                          <th scope="col">State</th>
                          <th scope="col">Footprint</th>
                          <th scope="col">Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {resources.worktrees.map((wt) => (
                          <tr key={wt.path} data-worktree={wt.path}>
                            <td>
                              <code>{wt.path}</code>
                            </td>
                            <td>
                              {wt.branch ? (
                                <code>{wt.branch}</code>
                              ) : (
                                <span className="sf-muted">—</span>
                              )}
                            </td>
                            <td>
                              {wt.main ? (
                                <Badge tone="neutral">main</Badge>
                              ) : wt.activeRunId ? (
                                <Badge tone="success" dot>
                                  active · {wt.activeRunId}
                                </Badge>
                              ) : wt.stale ? (
                                <Badge tone="warning">{wt.prunable ? "prunable" : "stale"}</Badge>
                              ) : (
                                <Badge tone="neutral">recent</Badge>
                              )}
                            </td>
                            <td className="sf-mono">
                              {wt.main ? (
                                <span className="sf-muted">base</span>
                              ) : (
                                formatBytes(wt.sizeBytes)
                              )}
                            </td>
                            <td>
                              {wt.stale && !wt.main && !wt.activeRunId ? (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={pruning !== null}
                                  onClick={() => void runPrune(false, [wt.path])}
                                >
                                  Prune
                                </Button>
                              ) : (
                                <span className="sf-muted">—</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </CardContent>
              </Card>
            </>
          )}
        </section>
      )}
    </div>
  );
}

const CONNECTIONS = [
  {
    id: "github",
    label: "GitHub App",
    detail: "acme org · checks, PRs, merge queue",
    connected: true,
  },
  {
    id: "slack",
    label: "Slack",
    detail: "#factory · low-tier approvals and questions",
    connected: true,
  },
  {
    id: "datadog",
    label: "Datadog",
    detail: "read-only queries for sre.investigate",
    connected: true,
  },
  {
    id: "sentry",
    label: "Sentry",
    detail: "needed by sre.investigate (checkout latency p99 is blocked)",
    connected: false,
  },
  { id: "pagerduty", label: "PagerDuty", detail: "incident intake", connected: true },
];

export function sortDemoConnections<T extends { connected: boolean }>(
  connections: readonly T[],
): T[] {
  return [...connections].sort((a, b) => Number(a.connected) - Number(b.connected));
}

export function DemoConnectionsScreen() {
  const { client } = useFactory();
  const connections = sortDemoConnections(CONNECTIONS);
  const disconnected = connections.filter((connection) => !connection.connected);
  const missing = new Intl.ListFormat("en").format(
    disconnected.map((connection) => connection.label),
  );
  return (
    <div className="sf-page">
      <header className="sf-page__head">
        <h1>Connections</h1>
        <span className="sf-muted">
          MCP grants and integrations; agents never hold the credentials
        </span>
      </header>
      {disconnected.length > 0 && (
        <div className="sf-ops-strip sf-ops-strip--attention">
          <p className="sf-ops-detail">
            <strong>{plural(disconnected.length, "integration")} not connected</strong>
            {" — connect "}
            {missing} below to resume blocked runs.
          </p>
        </div>
      )}
      <ul className="sf-cards">
        {connections.map((c) => (
          <li key={c.id}>
            <Card>
              <CardHeader
                title={c.label}
                description={c.detail}
                titleAs="h2"
                action={
                  c.connected ? (
                    <Badge tone="success" dot>
                      connected
                    </Badge>
                  ) : (
                    <Badge tone="warning" dot>
                      not connected
                    </Badge>
                  )
                }
              />
              {!c.connected && (
                <CardContent>
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={async () => {
                      const r = await client.act("r_sre1", { kind: "connect", connection: c.id });
                      toast[r.ok ? "success" : "error"](
                        r.ok ? "Sentry connected" : r.error,
                        r.ok ? { description: "The blocked investigation resumes." } : undefined,
                      );
                    }}
                  >
                    Connect {c.label}
                  </Button>
                </CardContent>
              )}
            </Card>
          </li>
        ))}
      </ul>
    </div>
  );
}
