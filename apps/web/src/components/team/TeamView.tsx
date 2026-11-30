/**
 * The Team screen's body (ADR-0015): who is in this factory, the roles each holds and what they amount to, the
 * groups, and, only for those who may see them (maintainers and admins, `read_restricted`), each
 * person's bound identities on GitHub, the tailnet, Slack and Linear. Read-only: the directory
 * changes through `factory team …` on the coordinator, which admins are pointed to.
 *
 * Pure: the screen (`screens/TeamScreen.tsx`) loads the directory and the viewer.
 */
import type { DirectoryResponse, Group, Identity, Role } from "@agentrail/contracts";
import { money } from "../../lib/format.ts";
import { expandRoles, may, ROLES, type Viewer } from "../../model/access.ts";
import { Badge, type BadgeTone } from "../ui/badge.tsx";

const ROLE_TONE: Record<Role, BadgeTone> = {
  admin: "purple",
  maintainer: "info",
  approver: "success",
  requester: "neutral",
  viewer: "neutral",
};

/** What each role adds, in a person's words (ADR-0015's table). */
export const ROLE_TEXT: Record<Role, string> = {
  viewer: "reads runs, the Inbox and the ledger",
  requester: "starts work and acts on their own runs",
  approver: "decides approvals a policy makes them eligible for, and reverts",
  maintainer: "operates runs and gates for everyone, and reads restricted artifacts and identities",
  admin: "manages the team, team policy, connections and nodes",
};

/** An identity as one line: the channel and the account, with its stable id when bound with one. */
export function identityText(i: Identity): { channel: string; account: string; stable?: string } {
  switch (i.kind) {
    case "gitlab":
      return { channel: "GitLab", account: `${i.origin}/${i.userId}` };
    case "bitbucket":
      return { channel: "Bitbucket", account: i.accountUuid };
    case "saml":
      return { channel: "SAML", account: `${i.issuer} / ${i.subject.value}` };
    case "oidc":
      return { channel: "OIDC", account: `${i.issuer} / ${i.sub}` };
    case "github":
      return {
        channel: "GitHub",
        account: i.login,
        ...(i.id !== undefined ? { stable: `id ${i.id}` } : {}),
      };
    case "tailnet":
      return {
        channel: "Tailnet",
        account: i.login,
        ...(i.id !== undefined ? { stable: `id ${i.id}` } : {}),
      };
    case "slack":
      return { channel: "Slack", account: `${i.team}/${i.user}` };
    case "linear":
      return { channel: "Linear", account: `${i.organization}/${i.user}` };
  }
}

/** The implied roles a person holds beyond those granted, for "also …". */
export function impliedRoles(granted: readonly Role[]): Role[] {
  const all = expandRoles(granted);
  return ROLES.filter((r) => all.has(r) && !granted.includes(r));
}

function Roles({ roles }: { roles: readonly Role[] }) {
  const implied = impliedRoles(roles);
  return (
    <span className="sf-team__roles">
      {ROLES.filter((r) => roles.includes(r)).map((r) => (
        <Badge key={r} tone={ROLE_TONE[r]} data-role={r}>
          {r}
        </Badge>
      ))}
      {implied.length > 0 && <span className="sf-muted">also {implied.join(", ")}</span>}
    </span>
  );
}

function YourAccess({ viewer }: { viewer: Viewer }) {
  const all = expandRoles(viewer.roles);
  const what = ROLES.filter((r) => all.has(r)).map((r) => ROLE_TEXT[r]);
  return (
    <p className="sf-team__you" data-viewer-roles={viewer.roles.join(" ")}>
      {viewer.roles.length === 0 ? (
        <>You hold no role here: you can only see what the factory lets anyone see.</>
      ) : (
        <>
          You are <Roles roles={viewer.roles} />: you {what.join("; ")}.
        </>
      )}
    </p>
  );
}

function Groups({ groups, names }: { groups: Group[]; names: Map<string, string> }) {
  if (groups.length === 0)
    return <p className="sf-muted">No groups. A group can own repositories and carry budgets.</p>;
  return (
    <table className="sf-table" data-team="groups">
      <thead>
        <tr>
          <th>Group</th>
          <th>Members</th>
          <th>Repositories</th>
          <th>Budgets</th>
        </tr>
      </thead>
      <tbody>
        {groups.map((g) => (
          <tr key={g.id} data-group={g.id}>
            <td>
              {g.displayName ?? g.id}
              <div className="sf-muted">
                <code>team:{g.id}</code>
              </div>
            </td>
            <td>{g.members.map((m) => names.get(m) ?? m).join(", ") || "—"}</td>
            <td>
              {(g.repos ?? []).length > 0
                ? (g.repos ?? []).map((r) => (
                    <code key={r} className="sf-team__repo">
                      {r}
                    </code>
                  ))
                : "—"}
            </td>
            <td className="sf-mono">
              {[
                g.budgets?.daily && `${money(g.budgets.daily.maxCostUsd)}/day`,
                g.budgets?.monthly && `${money(g.budgets.monthly.maxCostUsd)}/month`,
              ]
                .filter(Boolean)
                .join(" · ") || "—"}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function TeamView({ directory, viewer }: { directory: DirectoryResponse; viewer: Viewer }) {
  const full = directory.view === "full";
  const names = new Map(directory.users.map((u) => [u.id, u.displayName ?? u.id]));
  const users = [...directory.users].sort(
    (a, b) =>
      (a.status === "active" ? 0 : 1) - (b.status === "active" ? 0 : 1) ||
      (a.displayName ?? a.id).localeCompare(b.displayName ?? b.id),
  );
  return (
    <div className="sf-stack" data-directory-view={directory.view}>
      <YourAccess viewer={viewer} />
      <section className="sf-sec" aria-labelledby="team-people">
        <h2 id="team-people" className="sf-h">
          People · {directory.users.filter((u) => u.status === "active").length} active
        </h2>
        <table className="sf-table" data-team="users">
          <thead>
            <tr>
              <th>Person</th>
              <th>Roles</th>
              {full && <th>Identities</th>}
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id} data-user={u.id} data-status={u.status}>
                <td>
                  {u.displayName ?? u.id}
                  {u.id === viewer.id && <span className="sf-muted"> (you)</span>}
                  <div className="sf-muted">
                    <code>user:{u.id}</code>
                    {u.id === directory.owner && " · owner"}
                  </div>
                </td>
                <td>
                  <Roles roles={u.roles} />
                </td>
                {full && (
                  <td>
                    {"identities" in u && u.identities.length > 0 ? (
                      <ul className="sf-plain sf-team__ids">
                        {u.identities.map((i) => {
                          const t = identityText(i);
                          return (
                            <li key={`${t.channel}:${t.account}`} data-identity={i.kind}>
                              <span className="sf-muted">{t.channel}</span> <code>{t.account}</code>
                              {t.stable ? (
                                <span className="sf-muted"> · {t.stable}</span>
                              ) : (
                                <span className="sf-muted"> · login only</span>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    ) : (
                      <span className="sf-muted">none bound</span>
                    )}
                  </td>
                )}
                <td>
                  {u.status === "active" ? (
                    <Badge tone="success" dot>
                      active
                    </Badge>
                  ) : (
                    <Badge tone="neutral">deactivated</Badge>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="sf-muted" data-identities={full ? "shown" : "hidden"}>
          {full
            ? "Identities are what each channel names a person by. Separation of duties compares every identity a person has ever had."
            : "Identities (GitHub, tailnet, Slack, Linear accounts) are shown to maintainers and admins."}
        </p>
        <p className="sf-muted">
          {directory.defaultRole === "viewer"
            ? "People the directory doesn't list may read, but not start work or decide."
            : "People the directory doesn't list are refused."}
        </p>
      </section>
      <section className="sf-sec" aria-labelledby="team-groups">
        <h2 id="team-groups" className="sf-h">
          Groups · {directory.groups.length}
        </h2>
        <Groups groups={directory.groups} names={names} />
      </section>
      {may(viewer, "directory.manage") && viewer.mode === "team" && (
        <section className="sf-sec" aria-labelledby="team-manage" data-team-manage>
          <h2 id="team-manage" className="sf-h">
            Change the team
          </h2>
          <p className="sf-muted">
            As an admin, you change people, roles, identities and groups with{" "}
            <code>factory team</code> (<code>add</code>, <code>role</code>, <code>bind</code>,{" "}
            <code>unbind</code>, <code>deactivate</code>, <code>group</code>). Every change is
            recorded and shows here.
          </p>
        </section>
      )}
    </div>
  );
}
