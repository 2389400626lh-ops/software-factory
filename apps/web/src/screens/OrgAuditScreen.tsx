export type OrgAuditProps = {
  orgId: string;
  teams: readonly { id: string; projects: readonly string[] }[];
  connection?: { name: string; linked: boolean };
  canExport: boolean;
  verification?: { ok: false } | { ok: true; count: number; writer: string; seq: number };
  onVerify?: (file: File) => void;
};
export function OrgAuditScreen({
  orgId,
  teams,
  connection,
  canExport,
  verification,
  onVerify,
}: OrgAuditProps) {
  return (
    <main className="sf-page">
      <header className="sf-page__head">
        <h1>{orgId}</h1>
      </header>
      <section>
        <h2>Teams and projects</h2>
        {teams.length ? (
          <ul>
            {teams.map((t) => (
              <li key={t.id}>
                {t.id}
                <ul>
                  {t.projects.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        ) : (
          <p>No teams available.</p>
        )}
      </section>
      <section>
        <h2>Single sign-on</h2>
        {connection ? (
          <>
            <p>
              {connection.name} · {connection.linked ? "Linked" : "Available"}
            </p>
            {!connection.linked && (
              <form method="post" action="/api/v0/sso/link">
                <button type="submit">Link account</button>
              </form>
            )}
          </>
        ) : (
          <p>No connection configured.</p>
        )}
      </section>
      <section>
        <h2>Audit history</h2>
        {canExport && (
          <a href="/api/v0/audit/export" download>
            Download signed audit log
          </a>
        )}
        {onVerify && (
          <label>
            Verify audit bundle{" "}
            <input
              type="file"
              accept=".jsonl"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                if (file) onVerify(file);
              }}
            />
          </label>
        )}
        {verification && (
          <p role="status">
            {verification.ok
              ? `Verified ${verification.count} commits through ${verification.writer} #${verification.seq}.`
              : "Audit verification failed."}
          </p>
        )}
      </section>
    </main>
  );
}
