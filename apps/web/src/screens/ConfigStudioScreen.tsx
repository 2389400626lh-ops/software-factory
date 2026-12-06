/**
 * Turnkey Web Config Studio (/config, ADR-0028).
 *
 * Browse and edit `.factory/` files (factory.yaml, ModelRouters, workflows, agents, benchmarks),
 * validate offline against v1beta1 schemas with live plan diffs, test intake & router filters
 * with zero silent drops, and save via atomic apply or Git PR proposal.
 */
import type {
  ConfigApplyResponse,
  ConfigSaveMode,
  ConfigTestFilterResponse,
  ConfigTreeResponse,
  ConfigValidateResponse,
} from "@agentrail/contracts";
import { useEffect, useMemo, useState } from "react";
import { EmptyState } from "../components/ui/empty-state.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { useFactory } from "../data/react.tsx";
import {
  buildPromoteConfigPatch,
  defaultRouterDraft,
  groupConfigTree,
  newAgentTemplate,
  newBenchmarkTemplate,
  type RouterFormDraft,
  serializeRouterDraft,
} from "../model/config-studio.ts";
import "../styles/studio-benchmarks.css";

type StudioTab = "code" | "router-form" | "simulator";

export interface ConfigStudioProps {
  promote?: string;
}

export function ConfigStudioScreen({ promote }: ConfigStudioProps) {
  const { client } = useFactory();
  const studio = client.configStudio;
  const [tree, setTree] = useState<ConfigTreeResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activePath, setActivePath] = useState<string>("");
  const [content, setContent] = useState<string>("");
  const [dirty, setDirty] = useState(false);
  const [tab, setTab] = useState<StudioTab>("code");
  const [routerDraft, setRouterDraft] = useState<RouterFormDraft>(() =>
    defaultRouterDraft("coding-tier"),
  );
  const [validation, setValidation] = useState<ConfigValidateResponse | null>(null);
  const [saveMode, setSaveMode] = useState<ConfigSaveMode>("atomic");
  const [prBranch, setPrBranch] = useState("");
  const [prTitle, setPrTitle] = useState("");
  const [saveResult, setSaveResult] = useState<ConfigApplyResponse | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Filter & Router simulator state
  const [simSource, setSimSource] = useState("github.issue");
  const [simLabels, setSimLabels] = useState("bug");
  const [simRisk, setSimRisk] = useState<"low" | "medium" | "high">("high");
  const [simRetry, setSimRetry] = useState(0);
  const [simLines, setSimLines] = useState(120);
  const [simResult, setSimResult] = useState<ConfigTestFilterResponse | null>(null);

  const grouped = useMemo(() => groupConfigTree(tree?.entries ?? []), [tree]);

  async function openFile(path: string) {
    if (!studio) return;
    const res = await studio.readFile(path);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setActivePath(res.value.path);
    setContent(res.value.content);
    setDirty(false);
    setValidation(null);
    setSaveResult(null);
    setSaveError(null);
  }

  async function loadTree(selectPath?: string) {
    if (!studio) return;
    const res = await studio.tree();
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setTree(res.value);
    setSaveMode(res.value.defaultMode);
    if (selectPath) {
      await openFile(selectPath);
    } else if (!activePath && res.value.entries.length > 0) {
      const preferred =
        res.value.entries.find((e) => e.category === "routers")?.path ?? res.value.entries[0]!.path;
      await openFile(preferred);
    }
  }

  useEffect(() => {
    if (!studio) return;
    let cancelled = false;
    void studio.tree().then(async (res) => {
      if (cancelled) return;
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setTree(res.value);
      setSaveMode(res.value.defaultMode);
      if (res.value.entries.length > 0) {
        const preferred =
          res.value.entries.find((e) => e.category === "routers")?.path ??
          res.value.entries[0]?.path;
        if (preferred) {
          const loaded = await studio.readFile(preferred);
          if (!cancelled && loaded.ok) {
            setActivePath(loaded.value.path);
            setContent(loaded.value.content);
            setDirty(false);
          }
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [studio]);

  useEffect(() => {
    if (!promote) return;
    const [variantId, kind, target] = promote.split(":");
    const patch = buildPromoteConfigPatch({
      variantId: variantId || "winner",
      label: variantId || "Benchmark winner",
      ...(kind === "router" ? { router: target } : { model: target }),
    });
    setActivePath(patch.path);
    setContent(patch.content);
    setDirty(true);
    setTab("code");
  }, [promote]);

  if (!studio) {
    return (
      <div className="sf-page">
        <header className="sf-page__head">
          <h1>Config Studio</h1>
        </header>
        <EmptyState
          title="Config Studio is unavailable on this connection"
          text="Connect to a local or hosted factory coordinator with Config Studio enabled."
          tall
        />
      </div>
    );
  }

  if (error && !tree) {
    return (
      <div className="sf-page">
        <header className="sf-page__head">
          <h1>Config Studio</h1>
        </header>
        <EmptyState title="Couldn't load .factory configuration" text={error} tall />
      </div>
    );
  }

  if (!tree) {
    return (
      <div className="sf-page">
        <header className="sf-page__head">
          <h1>Config Studio</h1>
        </header>
        <Skeleton height={320} />
      </div>
    );
  }

  async function handleValidate() {
    if (!studio || !activePath) return;
    setBusy(true);
    setSaveError(null);
    const res = await studio.validate({
      files: [{ path: activePath, content }],
      checkTeamPolicy: true,
    });
    setBusy(false);
    if (!res.ok) {
      setSaveError(res.error);
      return;
    }
    setValidation(res.value);
  }

  async function handleSave() {
    if (!studio || !activePath) return;
    setBusy(true);
    setSaveError(null);
    setSaveResult(null);
    const res = await studio.apply({
      mode: saveMode,
      files: [{ path: activePath, content }],
      ...(saveMode === "pr" && prBranch.trim() ? { branch: prBranch.trim() } : {}),
      ...(saveMode === "pr" && prTitle.trim() ? { prTitle: prTitle.trim() } : {}),
    });
    setBusy(false);
    if (!res.ok) {
      setSaveError(res.error);
      return;
    }
    setSaveResult(res.value);
    if (saveMode === "atomic") {
      setDirty(false);
      await loadTree(activePath);
    }
  }

  async function handleSimulate() {
    if (!studio) return;
    setBusy(true);
    const labels = simLabels
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const res = await studio.testFilter({
      source: simSource,
      payload: { title: "Simulated work item", labels },
      workItem: { riskTier: simRisk, labels, domain: "software" },
      stage: {
        id: "implement",
        attempt: simRetry + 1,
        retryCount: simRetry,
        priorGateFailures: simRetry,
      },
      diff: { filesChanged: 3, linesChanged: simLines, paths: ["src/auth.ts"] },
      ...(dirty && activePath ? { overrides: [{ path: activePath, content }] } : {}),
    });
    setBusy(false);
    if (res.ok) setSimResult(res.value);
    else setSaveError(res.error);
  }

  function createNewFile(kind: "router" | "agent" | "benchmark") {
    if (kind === "router") {
      const draft = defaultRouterDraft("tiered-coding");
      setRouterDraft(draft);
      setActivePath(`routers/${draft.name}.yaml`);
      setContent(serializeRouterDraft(draft));
      setDirty(true);
      setTab("router-form");
    } else if (kind === "agent") {
      setActivePath("agents/reviewer.md");
      setContent(newAgentTemplate("reviewer", "coding-tier"));
      setDirty(true);
      setTab("code");
    } else {
      setActivePath("benchmarks/issue-to-pr-bench.yaml");
      setContent(newBenchmarkTemplate("issue-to-pr-bench"));
      setDirty(true);
      setTab("code");
    }
    setValidation(null);
    setSaveResult(null);
  }

  function syncRouterDraft(next: RouterFormDraft) {
    setRouterDraft(next);
    setActivePath(`routers/${next.name.trim() || "custom-router"}.yaml`);
    setContent(serializeRouterDraft(next));
    setDirty(true);
  }

  return (
    <div className="sf-page">
      <header className="sf-page__head">
        <div>
          <h1>Config Studio</h1>
          <p className="sf-muted">
            Edit <code>.factory/</code> definitions with offline v1beta1 validation, live intake
            &amp; model-router simulation, and atomic apply or Git PR proposals.
          </p>
        </div>
      </header>

      <div className="sf-studio">
        <aside className="sf-studio__sidebar">
          <div className="sf-studio__actions">
            <button
              type="button"
              className="sf-studio__btn"
              onClick={() => createNewFile("router")}
            >
              + Router
            </button>
            <button type="button" className="sf-studio__btn" onClick={() => createNewFile("agent")}>
              + Agent
            </button>
            <button
              type="button"
              className="sf-studio__btn"
              onClick={() => createNewFile("benchmark")}
            >
              + Benchmark
            </button>
          </div>
          {grouped.map((group) => (
            <div key={group.category}>
              <div className="sf-studio__group-title">{group.label}</div>
              <div className="sf-studio__file-list">
                {group.entries.map((entry) => (
                  <button
                    key={entry.path}
                    type="button"
                    className="sf-studio__file-btn"
                    data-active={entry.path === activePath}
                    onClick={() => void openFile(entry.path)}
                  >
                    <span className="sf-mono">{entry.path.replace(/^[^/]+\//, "")}</span>
                  </button>
                ))}
              </div>
            </div>
          ))}
        </aside>

        <section className="sf-studio__panel sf-stack">
          <div className="sf-studio__toolbar">
            <div className="sf-studio__tabs" role="tablist">
              <button
                type="button"
                role="tab"
                className="sf-studio__tab"
                data-active={tab === "code"}
                onClick={() => setTab("code")}
              >
                YAML / Markdown
              </button>
              <button
                type="button"
                role="tab"
                className="sf-studio__tab"
                data-active={tab === "router-form"}
                onClick={() => setTab("router-form")}
              >
                Model Router Builder
              </button>
              <button
                type="button"
                role="tab"
                className="sf-studio__tab"
                data-active={tab === "simulator"}
                onClick={() => setTab("simulator")}
              >
                Test Filters &amp; Routers
              </button>
            </div>
            <span className="sf-mono sf-muted">
              .factory/{activePath || "(select a file)"} {dirty ? "· unsaved" : ""}
            </span>
          </div>

          {tab === "code" && (
            <div className="sf-stack">
              <div className="sf-studio__field">
                <label htmlFor="sf-config-path">Path inside .factory/</label>
                <input
                  id="sf-config-path"
                  className="sf-studio__input sf-mono"
                  value={activePath}
                  onChange={(e) => {
                    setActivePath(e.target.value);
                    setDirty(true);
                  }}
                />
              </div>
              <textarea
                aria-label="Configuration file editor"
                className="sf-studio__editor"
                value={content}
                onChange={(e) => {
                  setContent(e.target.value);
                  setDirty(true);
                }}
                spellCheck={false}
              />
            </div>
          )}

          {tab === "router-form" && (
            <div className="sf-studio__form">
              <div className="sf-studio__grid2">
                <div className="sf-studio__field">
                  <label htmlFor="rf-name">Router name</label>
                  <input
                    id="rf-name"
                    className="sf-studio__input sf-mono"
                    value={routerDraft.name}
                    onChange={(e) => syncRouterDraft({ ...routerDraft, name: e.target.value })}
                  />
                </div>
                <div className="sf-studio__field">
                  <label htmlFor="rf-strategy">Strategy</label>
                  <select
                    id="rf-strategy"
                    className="sf-studio__select"
                    value={routerDraft.strategy}
                    onChange={(e) =>
                      syncRouterDraft({
                        ...routerDraft,
                        strategy: e.target.value === "classifier" ? "classifier" : "rules",
                      })
                    }
                  >
                    <option value="rules">Deterministic CEL rules (offline replayable)</option>
                    <option value="classifier">Bounded LLM classifier (fail-closed default)</option>
                  </select>
                </div>
              </div>

              <div className="sf-studio__grid2">
                <div className="sf-studio__field">
                  <label htmlFor="rf-default-model">Default concrete model</label>
                  <input
                    id="rf-default-model"
                    className="sf-studio__input sf-mono"
                    value={routerDraft.defaultModel}
                    onChange={(e) =>
                      syncRouterDraft({ ...routerDraft, defaultModel: e.target.value })
                    }
                  />
                </div>
                <div className="sf-studio__field">
                  <label htmlFor="rf-default-harness">Default harness (optional)</label>
                  <input
                    id="rf-default-harness"
                    className="sf-studio__input sf-mono"
                    placeholder="claude-code, codex, gemini-cli"
                    value={routerDraft.defaultHarness}
                    onChange={(e) =>
                      syncRouterDraft({ ...routerDraft, defaultHarness: e.target.value })
                    }
                  />
                </div>
              </div>

              <div className="sf-stack">
                <div className="sf-studio__toolbar">
                  <strong>Ordered CEL rules (first match wins)</strong>
                  <button
                    type="button"
                    className="sf-studio__btn"
                    onClick={() =>
                      syncRouterDraft({
                        ...routerDraft,
                        rules: [
                          ...routerDraft.rules,
                          {
                            id: `rule_${routerDraft.rules.length + 1}`,
                            description: "",
                            when: "risk.tier == 'medium'",
                            model: "openai/gpt-5.1-codex",
                            harness: "codex",
                          },
                        ],
                      })
                    }
                  >
                    + Add rule
                  </button>
                </div>
                {routerDraft.rules.map((rule, idx) => (
                  <div key={rule.id || `rule-${rule.when}`} className="sf-studio__rule-card">
                    <div className="sf-studio__grid2">
                      <div className="sf-studio__field">
                        <label htmlFor={`rule-id-${rule.id}`}>Rule ID</label>
                        <input
                          id={`rule-id-${rule.id}`}
                          className="sf-studio__input sf-mono"
                          value={rule.id}
                          onChange={(e) => {
                            const rules = [...routerDraft.rules];
                            rules[idx] = { ...rule, id: e.target.value };
                            syncRouterDraft({ ...routerDraft, rules });
                          }}
                        />
                      </div>
                      <div className="sf-studio__field">
                        <label htmlFor={`rule-model-${rule.id}`}>Target model</label>
                        <input
                          id={`rule-model-${rule.id}`}
                          className="sf-studio__input sf-mono"
                          value={rule.model}
                          onChange={(e) => {
                            const rules = [...routerDraft.rules];
                            rules[idx] = { ...rule, model: e.target.value };
                            syncRouterDraft({ ...routerDraft, rules });
                          }}
                        />
                      </div>
                    </div>
                    <div className="sf-studio__field">
                      <label htmlFor={`rule-when-${rule.id}`}>
                        When (CEL expression over work, risk, change, stage)
                      </label>
                      <input
                        id={`rule-when-${rule.id}`}
                        className="sf-studio__input sf-mono"
                        value={rule.when}
                        onChange={(e) => {
                          const rules = [...routerDraft.rules];
                          rules[idx] = { ...rule, when: e.target.value };
                          syncRouterDraft({ ...routerDraft, rules });
                        }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === "simulator" && (
            <div className="sf-stack">
              <div className="sf-studio__grid2">
                <div className="sf-studio__field">
                  <label htmlFor="sim-source">Inbound source</label>
                  <select
                    id="sim-source"
                    className="sf-studio__select"
                    value={simSource}
                    onChange={(e) => setSimSource(e.target.value)}
                  >
                    <option value="github.issue">github.issue</option>
                    <option value="github.pull_request">github.pull_request</option>
                    <option value="linear.issue">linear.issue</option>
                    <option value="jira.issue">jira.issue</option>
                    <option value="slack.message">slack.message</option>
                    <option value="pagerduty.incident">pagerduty.incident</option>
                    <option value="sentry.alert">sentry.alert</option>
                  </select>
                </div>
                <div className="sf-studio__field">
                  <label htmlFor="sim-labels">Labels (comma-separated)</label>
                  <input
                    id="sim-labels"
                    className="sf-studio__input sf-mono"
                    value={simLabels}
                    onChange={(e) => setSimLabels(e.target.value)}
                  />
                </div>
                <div className="sf-studio__field">
                  <label htmlFor="sim-risk">Risk tier</label>
                  <select
                    id="sim-risk"
                    className="sf-studio__select"
                    value={simRisk}
                    onChange={(e) => setSimRisk(e.target.value as "low" | "medium" | "high")}
                  >
                    <option value="low">low</option>
                    <option value="medium">medium</option>
                    <option value="high">high</option>
                  </select>
                </div>
                <div className="sf-studio__field">
                  <label htmlFor="sim-retry">Prior gate retries</label>
                  <input
                    id="sim-retry"
                    type="number"
                    min={0}
                    max={10}
                    className="sf-studio__input sf-mono"
                    value={simRetry}
                    onChange={(e) => setSimRetry(Number(e.target.value) || 0)}
                  />
                </div>
                <div className="sf-studio__field">
                  <label htmlFor="sim-lines">Diff lines changed</label>
                  <input
                    id="sim-lines"
                    type="number"
                    min={0}
                    className="sf-studio__input sf-mono"
                    value={simLines}
                    onChange={(e) => setSimLines(Number(e.target.value) || 0)}
                  />
                </div>
              </div>
              <div>
                <button
                  type="button"
                  className="sf-studio__btn sf-studio__btn--primary"
                  disabled={busy}
                  onClick={() => void handleSimulate()}
                >
                  Run filter &amp; router simulation
                </button>
              </div>
              {simResult && (
                <div className="sf-stack">
                  <div>
                    <strong>Intake match log (zero silent drops)</strong>
                    <div className="sf-bench__table-wrap">
                      <table className="sf-bench__table">
                        <thead>
                          <tr>
                            <th>Intake ID</th>
                            <th>Source</th>
                            <th>Workflow</th>
                            <th>Result</th>
                            <th>Reason</th>
                          </tr>
                        </thead>
                        <tbody>
                          {simResult.matches.map((m) => (
                            <tr key={m.id}>
                              <td className="sf-mono">{m.id}</td>
                              <td className="sf-mono">{m.sourceType}</td>
                              <td className="sf-mono">{m.workflow}</td>
                              <td>
                                <span
                                  className={`sf-bench__pill ${m.matched ? "sf-bench__pill--pass" : "sf-bench__pill--fail"}`}
                                >
                                  {m.matched ? "matched" : "skipped"}
                                </span>
                              </td>
                              <td>{m.reasons.join("; ")}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                  <div>
                    <strong>ModelRouter decisions</strong>
                    <div className="sf-bench__table-wrap">
                      <table className="sf-bench__table">
                        <thead>
                          <tr>
                            <th>Router</th>
                            <th>Route</th>
                            <th>Resolved model</th>
                            <th>Reason</th>
                          </tr>
                        </thead>
                        <tbody>
                          {simResult.routers.map((r) => (
                            <tr key={r.router}>
                              <td className="sf-mono">{r.router}</td>
                              <td className="sf-mono">{r.decision?.matchedRoute ?? "refused"}</td>
                              <td className="sf-mono">{r.decision?.resolvedModel ?? "—"}</td>
                              <td>{r.decision?.reason ?? r.error}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Validation & Save Bar */}
          {tab !== "simulator" && (
            <div className="sf-stack">
              <div className="sf-studio__toolbar">
                <div className="sf-studio__actions">
                  <button
                    type="button"
                    className="sf-studio__btn"
                    disabled={busy || !activePath}
                    onClick={() => void handleValidate()}
                  >
                    Validate &amp; plan diff
                  </button>
                  <select
                    aria-label="Save mode"
                    className="sf-studio__select"
                    style={{ width: "auto" }}
                    value={saveMode}
                    onChange={(e) => setSaveMode(e.target.value as ConfigSaveMode)}
                    disabled={!tree.writable}
                  >
                    <option value="atomic">Atomic apply to .factory/</option>
                    <option value="pr">Propose as Git PR</option>
                  </select>
                  <button
                    type="button"
                    className="sf-studio__btn sf-studio__btn--primary"
                    disabled={busy || !tree.writable || !activePath}
                    onClick={() => void handleSave()}
                  >
                    {saveMode === "pr" ? "Propose PR" : "Apply atomically"}
                  </button>
                </div>
              </div>

              {saveMode === "pr" && (
                <div className="sf-studio__grid2">
                  <div className="sf-studio__field">
                    <label htmlFor="pr-branch">PR branch (optional)</label>
                    <input
                      id="pr-branch"
                      className="sf-studio__input sf-mono"
                      placeholder="factory/update-router"
                      value={prBranch}
                      onChange={(e) => setPrBranch(e.target.value)}
                    />
                  </div>
                  <div className="sf-studio__field">
                    <label htmlFor="pr-title">PR title (optional)</label>
                    <input
                      id="pr-title"
                      className="sf-studio__input"
                      placeholder="chore(factory): update model router"
                      value={prTitle}
                      onChange={(e) => setPrTitle(e.target.value)}
                    />
                  </div>
                </div>
              )}

              {saveError && <div className="sf-studio__diag">{saveError}</div>}
              {saveResult && (
                <div className="sf-studio__banner-ok">
                  {saveResult.mode === "pr"
                    ? `Prepared PR proposal on branch ${saveResult.pr?.branch ?? "factory/config"}${saveResult.pr?.url ? ` (${saveResult.pr.url})` : ""}.`
                    : saveResult.changed
                      ? `Applied ${saveResult.changes.filter((c) => c.action !== "unchanged").length} file(s) atomically to .factory/.`
                      : "No changes to apply."}
                </div>
              )}

              {validation && (
                <div className="sf-stack">
                  {validation.ok ? (
                    <div className="sf-studio__banner-ok">
                      Valid against factory/v1beta1 schemas and router CEL checks.
                    </div>
                  ) : (
                    validation.diagnostics.map((d) => (
                      <div
                        key={`${d.path}:${d.pointer}:${d.code}:${d.message}`}
                        className="sf-studio__diag"
                      >
                        <strong className="sf-mono">{d.path}</strong> {d.pointer} — {d.message}
                      </div>
                    ))
                  )}
                  {validation.changes.map(
                    (ch) =>
                      ch.diff && (
                        <div key={ch.path}>
                          <div className="sf-studio__group-title">
                            Plan diff · {ch.path} ({ch.action})
                          </div>
                          <pre className="sf-studio__diff">{ch.diff}</pre>
                        </div>
                      ),
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
