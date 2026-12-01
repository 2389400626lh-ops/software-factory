/**
 * App shell: nav, Team/Mine switch, running-now pill, ⌘K command menu and the theme toggle.
 * Composed from affectUI's SegmentedControl, RunningNow, CommandMenu, IconButton, Kbd and Toaster.
 *
 * Phase 2, in team mode only: the Team and Nodes entries, who you are signed in as with your
 * roles, and on a read replica the banner saying how stale it is (ADR-0015, ADR-0013). Solo mode
 * shows none of them.
 */
import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { ReplicaBannerView } from "@/components/team/ReplicaBanner";
import { Badge } from "@/components/ui/badge";
import { IconButton } from "@/components/ui/icon-button";
import { Kbd } from "@/components/ui/kbd";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Toaster } from "@/components/ui/toaster";
import { Tooltip } from "@/components/ui/tooltip";
import type { ConnectionState } from "@/data/client";
import {
  useConnection,
  useFactory,
  useInbox,
  useMe,
  useNode,
  useNow,
  usePeople,
  useRuns,
  useViewer,
} from "@/data/react";
import { useHosted } from "@/hosted/context";
import { OnboardingBanner } from "@/hosted/OnboardingBanner";
import { WorkspaceSwitcher } from "@/hosted/WorkspaceSwitcher";
import { replicaBanner, type Viewer } from "@/model/access";
import type { Scope } from "@/model/inbox";
import { filterScope } from "@/model/inbox";
import { isFinal } from "@/model/states";
import { usePrefs } from "@/theme/prefs";
import { CommandPalette } from "./CommandPalette";
import { navItems } from "./nav.ts";
import { RunningPill } from "./RunningPill";

export { type NavPath, navItems } from "./nav.ts";

const CONNECTION_LABEL: Record<ConnectionState, string> = {
  live: "live",
  connecting: "connecting…",
  reconnecting: "reconnecting…",
  offline: "offline, retrying",
};

/** Where the data comes from: a "demo data" badge on fixtures, the server and stream state otherwise. */
function DataSourceBadge() {
  const { client, demoReason, serverVersion } = useFactory();
  const connection = useConnection();
  const node = useNode();
  const hosted = useHosted();
  if (client.source === "fixtures")
    return (
      <Tooltip content={demoReason ? `Demo data: ${demoReason}` : "Demo data"} side="right">
        <Badge tone="warning" className="sf-nav__env" tabIndex={0} data-source="fixtures">
          demo data
        </Badge>
      </Tooltip>
    );
  const s = connection === "live" ? "pass" : connection === "offline" ? "fail" : "running";
  return (
    <span className="sf-nav__env sf-muted" data-source="api">
      {hosted ? "hosted" : node && node.role !== "solo" ? node.role : "local"}
      {serverVersion ? ` · v${serverVersion}` : ""}
      {client.capabilities.agents ? "" : " · verify-only"} ·{" "}
      <span className="sf-s" data-s={s}>
        {CONNECTION_LABEL[connection]}
      </span>
    </span>
  );
}

const Sun = () => (
  <svg
    viewBox="0 0 24 24"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    aria-hidden="true"
  >
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
  </svg>
);
const Moon = () => (
  <svg
    viewBox="0 0 24 24"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z" />
  </svg>
);

export function Shell() {
  const { theme, toggleTheme, scope, setScope } = usePrefs();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const me = useMe();
  const viewer = useViewer();
  const { client } = useFactory();
  const hosted = useHosted();
  const nav = navItems(client.capabilities, viewer, hosted !== null);
  const inbox = useInbox();
  const runs = useRuns();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const navigate = useNavigate();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const counts = useMemo(
    () => ({
      inbox: inbox.data ? filterScope(inbox.data, scope, me.id).length : undefined,
      runs: runs.data ? runs.data.filter((r) => !isFinal(r.state)).length : undefined,
      review: 4,
    }),
    [inbox.data, runs.data, scope, me.id],
  );

  const isActive = (to: string) =>
    to === "/" ? path === "/" : path === to || path.startsWith(`${to}/`);

  return (
    <div className="sf-shell">
      <a className="sf-skip" href="#main">
        Skip to content
      </a>
      <nav className="sf-nav" aria-label="Main">
        <div className="sf-nav__team">
          <span className="sf-nav__logo" aria-hidden="true">
            ◆
          </span>
          Factory
          <DataSourceBadge />
        </div>
        <ul>
          {nav.map((n, i) => (
            <li
              key={n.to}
              className={n.section && nav[i - 1]?.section !== n.section ? "sf-nav__sep" : undefined}
            >
              <Link
                to={n.to}
                className="sf-nav__link"
                aria-current={isActive(n.to) ? "page" : undefined}
              >
                <span>{n.label}</span>
                {n.count && counts[n.count] !== undefined && (
                  <span className="sf-nav__count">{counts[n.count]}</span>
                )}
              </Link>
            </li>
          ))}
        </ul>
        {hosted ? <WorkspaceSwitcher /> : <SignedIn viewer={viewer} />}
        <ActingAs />
      </nav>
      <div className="sf-main">
        <header className="sf-top">
          <SegmentedControl<Scope>
            aria-label="Whose items"
            size="sm"
            value={scope}
            onChange={setScope}
            options={[
              { value: "team", label: "Team" },
              { value: "mine", label: "Mine" },
            ]}
          />
          <div className="sf-top__right">
            <RunningPill />
            <Tooltip content="Commands" shortcut="⌘K" side="bottom">
              <button
                type="button"
                className="sf-cmdk-trigger"
                onClick={() => setPaletteOpen(true)}
              >
                Search or run a command <Kbd keys={["mod", "K"]} />
              </button>
            </Tooltip>
            <IconButton
              variant="ghost"
              size="sm"
              icon={theme === "dark" ? <Sun /> : <Moon />}
              label={theme === "dark" ? "Switch to light" : "Switch to dark"}
              onClick={toggleTheme}
            />
          </div>
        </header>
        <ReplicaBanner />
        {hosted && <OnboardingBanner />}
        <main id="main" className="sf-content" tabIndex={-1}>
          <Outlet />
        </main>
      </div>
      {paletteOpen && (
        <CommandPalette
          onClose={() => setPaletteOpen(false)}
          navigate={(to) => {
            setPaletteOpen(false);
            navigate({ to });
          }}
        />
      )}
      <Toaster position="bottom-right" />
    </div>
  );
}

const VIA: Record<NonNullable<Viewer["via"]>, string> = {
  loopback: "this machine",
  owner_socket: "the owner's socket",
  owner_session: "factory login",
  tailnet: "the tailnet",
  github_session: "GitHub",
};

/** Team mode: who you are signed in as, your roles and how the factory knows it was you. */
function SignedIn({ viewer }: { viewer: Viewer }) {
  const me = useMe();
  if (viewer.mode !== "team") return null;
  return (
    <p className="sf-signedin" data-signed-in={viewer.id}>
      <span>{me.name}</span>
      <span className="sf-muted">
        {viewer.roles.length > 0 ? viewer.roles.join(", ") : "no role"}
        {viewer.via ? ` · via ${VIA[viewer.via]}` : ""}
      </span>
    </p>
  );
}

/** The replica banner, from the node that answered; nothing on a coordinator or a solo factory. */
function ReplicaBanner() {
  const node = useNode();
  const now = useNow(5_000);
  const banner = replicaBanner(node, now);
  return banner ? <ReplicaBannerView banner={banner} /> : null;
}

/** Fixture-only: switch who you are, to try separation of duties and quorum. */
function ActingAs() {
  const { controls } = useFactory();
  const me = useMe();
  const people = usePeople();
  if (!controls) return null;
  return (
    <label className="sf-actas">
      <span className="sf-muted">Acting as (fixtures)</span>
      <select value={me.id} onChange={(e) => controls.setActingAs(e.target.value)}>
        {[...people.values()]
          .filter((p) => p.kind === "user")
          .map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
      </select>
    </label>
  );
}
