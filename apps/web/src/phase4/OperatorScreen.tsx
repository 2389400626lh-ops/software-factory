import { API_ROUTES, type SwitchTarget } from "@agentrail/contracts";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useEffect, useState } from "react";
import { Section } from "../components/bits.tsx";
import { Button } from "../components/ui/button.tsx";
import { useFactory, useViewer } from "../data/react.tsx";
import { may, type Viewer } from "../model/access.ts";
import type { AuditInbox, OperatorRequest, Overview, Receipt, ScopeStatus } from "./client.ts";
import "./operator.css";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const segment = encodeURIComponent;
const label = (name: string) => {
  const text = name.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ");
  return text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();
};

function useRequest<T>(request: OperatorRequest, path: string, revision = 0) {
  const [result, setResult] = useState<{
    path: string;
    revision: number;
    data?: T;
    error?: string;
  }>();
  useEffect(() => {
    const controller = new AbortController();
    void request<T>(path, undefined, controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setResult({ path, revision, data });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setResult({ path, revision, error: errorText(error) });
      },
    );
    return () => controller.abort();
  }, [request, path, revision]);
  return result?.path === path
    ? { ...result, refreshing: result.revision !== revision }
    : undefined;
}

function State({ error }: { error?: string }) {
  return error ? <p role="alert">{error}</p> : <p role="status">Loading…</p>;
}

export function OperatorDetails({ value }: { value: unknown }) {
  if (Array.isArray(value))
    return value.length ? (
      <ul>
        {value.map((entry, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: stateless rows of one immutable response
          <li key={i}>
            <OperatorDetails value={entry} />
          </li>
        ))}
      </ul>
    ) : (
      <span className="sf-muted">None</span>
    );
  if (value === null || value === undefined) return <span className="sf-muted">Unavailable</span>;
  if (typeof value !== "object")
    return (
      <>
        {typeof value === "boolean"
          ? value
            ? "Yes"
            : "No"
          : value === "insufficient_data"
            ? "Insufficient data"
            : String(value)}
      </>
    );
  return (
    <dl className="sf-operator__details">
      {Object.entries(value).map(([name, field]) => (
        <div key={name}>
          <dt>{label(name)}</dt>
          <dd>
            {name === "hash" && typeof field === "string" && /^sha256:[a-f0-9]{64}$/.test(field) ? (
              <a href={API_ROUTES.blob.replace(":hash", segment(field))}>{field}</a>
            ) : (
              <OperatorDetails value={field} />
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function ReceiptView({ receipt }: { receipt: Receipt }) {
  return (
    <p role="status">
      Applied receipt <code>{receipt.eventId}</code>
      {receipt.generation !== undefined && ` · Active generation ${receipt.generation}`}
    </p>
  );
}

function useWrite(request: OperatorRequest, reload: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<Receipt>();
  return {
    busy,
    error,
    receipt,
    async submit(path: string, body: unknown) {
      setBusy(true);
      setError("");
      setReceipt(undefined);
      try {
        setReceipt(await request<Receipt>(path, body));
        reload();
      } catch (error) {
        setError(errorText(error));
        reload();
      } finally {
        setBusy(false);
      }
    },
  };
}

function WriteFeedback({ result }: { result: ReturnType<typeof useWrite> }) {
  return result.error ? (
    <p role="alert">{result.error}</p>
  ) : result.receipt ? (
    <ReceiptView receipt={result.receipt} />
  ) : null;
}

function SwitchControl({
  name,
  target,
  generation,
  enabled,
  request,
  reload,
}: {
  name: string;
  target: SwitchTarget;
  generation: number;
  enabled: boolean;
  request: OperatorRequest;
  reload(): void;
}) {
  const result = useWrite(request, reload);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const reason = new FormData(event.currentTarget).get("reason");
    void result.submit("/switch", {
      target,
      expectedGeneration: generation,
      enabled: !enabled,
      reason,
    });
  }
  return (
    <Section title={name}>
      <p>
        {enabled ? "Stopped" : "Running"} · Active generation {generation}
      </p>
      <form className="sf-operator__form" onSubmit={submit}>
        <label>
          Reason <input name="reason" required maxLength={500} />
        </label>
        <Button type="submit" variant={enabled ? "secondary" : "destructive"} loading={result.busy}>
          {enabled ? "Resume autonomy" : "Stop autonomy"}
        </Button>
      </form>
      <WriteFeedback result={result} />
    </Section>
  );
}

export function AutonomySummary({ status, operator }: { status: ScopeStatus; operator: boolean }) {
  if (!operator) return null;
  const { fence, promotion, pendingAudits, oldestPendingAgeMs } = status;
  return (
    <Section title="Autonomy status">
      <p>
        Mode <strong>{fence.mode}</strong> ·{" "}
        {status.eligible ? "Auto approval active" : "Human approval required"}
      </p>
      <p>
        Workflow switch generation {fence.teamSwitchGen} · Factory switch generation{" "}
        {fence.globalSwitchGen}
      </p>
      <p>
        {pendingAudits} pending audits
        {oldestPendingAgeMs === null
          ? ""
          : ` · oldest ${Math.floor(oldestPendingAgeMs / 60000)} min`}
      </p>
      <details open>
        <summary>Promotion eligibility</summary>
        <OperatorDetails value={promotion} />
      </details>
      <details>
        <summary>Demotion history</summary>
        <OperatorDetails value={status.demotions} />
      </details>
    </Section>
  );
}

function ScopeControls({
  status,
  path,
  request,
  reload,
}: {
  status: ScopeStatus;
  path: string;
  request: OperatorRequest;
  reload(): void;
}) {
  const result = useWrite(request, reload);
  const { fence, promotion } = status;
  function demote(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void result.submit(path + "/demote", {
      expectedFence: fence,
      reason: new FormData(event.currentTarget).get("reason"),
    });
  }
  function promote(mode: "shadow" | "auto") {
    void result.submit(path + "/promote", {
      expectedFence: fence,
      mode,
      cohortDigest: promotion.cohort?.cohortDigest,
    });
  }
  return (
    <>
      <Section title="Change autonomy mode">
        <form className="sf-operator__form" onSubmit={demote}>
          <label>
            Demotion reason <input name="reason" required maxLength={500} />
          </label>
          <Button type="submit" variant="secondary" loading={result.busy}>
            Demote to human approval
          </Button>
        </form>
        <div className="sf-operator__form">
          {promotion.canEnableShadow && (
            <Button disabled={result.busy} onClick={() => promote("shadow")}>
              Enable shadow
            </Button>
          )}
          {promotion.canPromoteToAuto && (
            <Button disabled={result.busy} onClick={() => promote("auto")}>
              Promote to auto
            </Button>
          )}
        </div>
        <WriteFeedback result={result} />
      </Section>
      <SwitchControl
        name="Workflow kill switch"
        target={status.target}
        generation={fence.teamSwitchGen}
        enabled={status.workflowSwitchActive}
        request={request}
        reload={reload}
      />
    </>
  );
}

function AuditQueue({
  scope,
  status,
  request,
  revision,
  reload,
  canDecide,
}: {
  scope: string;
  status: ScopeStatus;
  request: OperatorRequest;
  revision: number;
  reload(): void;
  canDecide: boolean;
}) {
  const path = `/audit/${segment(scope)}`;
  const policyDigest = status.fence.policyDigest;
  const inbox = useRequest<AuditInbox>(
    request,
    `${path}?policyDigest=${segment(policyDigest)}`,
    revision,
  );
  const result = useWrite(request, reload);
  function decide(event: FormEvent<HTMLFormElement>, auditId: string) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void result.submit(path + "/decide", {
      auditId,
      policyDigest,
      outcome: form.get("outcome"),
      reason: form.get("reason"),
    });
  }
  return (
    <Section title="Audit inbox">
      {inbox?.data ? (
        inbox.data.entries.length ? (
          <ul className="sf-operator__audits">
            {inbox.data.entries.map((entry) => (
              <li key={entry.auditId}>
                <Link to="/runs/$runId" params={{ runId: entry.runId }}>
                  {entry.runId}
                </Link>{" "}
                · {entry.effect}
                <p>
                  <code>{entry.artifactHash}</code> · Queued <time>{entry.enqueuedAt}</time>
                </p>
                {canDecide && (
                  <form
                    className="sf-operator__form"
                    onSubmit={(event) => decide(event, entry.auditId)}
                  >
                    <label>
                      Decision{" "}
                      <select name="outcome">
                        <option value="pass">Pass</option>
                        <option value="fail">Fail</option>
                      </select>
                    </label>
                    <label>
                      Reason <input name="reason" required maxLength={500} />
                    </label>
                    <Button type="submit" variant="secondary" loading={result.busy}>
                      Record audit decision
                    </Button>
                  </form>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p>No pending audits</p>
        )
      ) : (
        <State error={inbox?.error} />
      )}
      <WriteFeedback result={result} />
    </Section>
  );
}

function ScopePanel({
  scope,
  canControl,
  canDecide,
  request,
  revision,
  reload,
}: {
  scope: string;
  canControl: boolean;
  canDecide: boolean;
  request: OperatorRequest;
  revision: number;
  reload(): void;
}) {
  const path = `/autonomy/${segment(scope)}`;
  const status = useRequest<ScopeStatus>(request, path, revision);
  return status?.data ? (
    <div aria-busy={status.refreshing}>
      <AutonomySummary status={status.data} operator />
      {canControl && (
        <ScopeControls status={status.data} path={path} request={request} reload={reload} />
      )}
      <AuditQueue
        scope={scope}
        status={status.data}
        request={request}
        revision={revision}
        reload={reload}
        canDecide={canDecide}
      />
    </div>
  ) : (
    <State error={status?.error} />
  );
}

export function OperatorLookupResult({
  path,
  result,
}: {
  path: string;
  result: Record<string, unknown>;
}) {
  return path === "/opaque-refs" && typeof result.runId === "string" ? (
    <p role="status">
      <Link to="/runs/$runId" params={{ runId: result.runId }}>
        Open restricted run {result.runId}
      </Link>
      {typeof result.approvalId === "string" && <> · Approval {result.approvalId}</>}
    </p>
  ) : (
    <OperatorDetails value={result} />
  );
}

function Lookup({
  title,
  prompt,
  path,
  request,
}: {
  title: string;
  prompt: string;
  path: string;
  request: OperatorRequest;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<Record<string, unknown>>();
  async function lookup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = String(new FormData(event.currentTarget).get("id") ?? "").trim();
    if (!id || id === "." || id === "..") return;
    setResult(undefined);
    setError("");
    setBusy(true);
    try {
      setResult(await request<Record<string, unknown>>(`${path}/${segment(id)}`));
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Section title={title}>
      <form className="sf-operator__form" onSubmit={lookup}>
        <label>
          {prompt} <input name="id" required />
        </label>
        <Button type="submit" variant="secondary" loading={busy}>
          Look up
        </Button>
      </form>
      {error && <p role="alert">{error}</p>}
      {result && <OperatorLookupResult path={path} result={result} />}
    </Section>
  );
}

function OperatorPanel({ request, viewer }: { request: OperatorRequest; viewer: Viewer }) {
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState("");
  const overview = useRequest<Overview>(request, "", revision);
  const reload = () => setRevision((r) => r + 1);
  const info = overview?.data;
  const scope = info?.scopes.find((entry) => entry.key === selected)?.key ?? info?.scopes[0]?.key;
  return (
    <>
      {info ? (
        <>
          {info.operator && (
            <Section title="Autonomy scope">
              {scope ? (
                <label>
                  Workflow and action{" "}
                  <select value={scope} onChange={(e) => setSelected(e.target.value)}>
                    {info.scopes.map(({ key, workflow, action, riskTier }) => (
                      <option key={key} value={key}>
                        {workflow} · {action} · {riskTier} · {key.slice(7, 19)}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <p>No autonomy scopes are configured</p>
              )}
            </Section>
          )}
          {info.operator && scope && (
            <ScopePanel
              key={scope}
              scope={scope}
              request={request}
              canControl={info.canControl}
              canDecide={may(viewer, "runs.act_any")}
              revision={revision}
              reload={reload}
            />
          )}
          {info.factorySwitch && (
            <SwitchControl
              name="Factory kill switch"
              target={{ kind: "global" }}
              request={request}
              reload={reload}
              {...info.factorySwitch}
            />
          )}
          <Lookup title="Workflow evidence" prompt="Run ID" path="/evidence" request={request} />
          {info.operator && (
            <>
              <Lookup
                title="Judge calibration"
                prompt="Workflow"
                path="/calibration"
                request={request}
              />
              <Lookup
                title="Replay comparison"
                prompt="Report ID"
                path="/replay"
                request={request}
              />
            </>
          )}
          {info.canReadRestricted && (
            <Lookup
              title="Restricted reference"
              prompt="Opaque reference"
              path="/opaque-refs"
              request={request}
            />
          )}
        </>
      ) : (
        <State error={overview?.error} />
      )}
    </>
  );
}

export function OperatorScreen() {
  const { client } = useFactory();
  const viewer = useViewer();
  return (
    <main className="sf-page sf-operator">
      <header className="sf-page__head">
        <h1>Workflow operations</h1>
      </header>
      {client.operatorRequest ? (
        <OperatorPanel key={viewer.id} request={client.operatorRequest} viewer={viewer} />
      ) : (
        <p>Workflow operations require a connected factory.</p>
      )}
    </main>
  );
}
