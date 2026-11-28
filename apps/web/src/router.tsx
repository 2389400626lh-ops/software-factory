import { createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { BudgetsScreen } from "@/screens/BudgetsScreen";
import { ConnectionsRoute } from "@/screens/ConnectionsScreen";
import { ContextRecordScreen } from "@/screens/ContextRecordScreen";
import { ContextScreen } from "@/screens/ContextScreen";
import { FindingsReportScreen } from "@/screens/FindingsReportScreen";
import { gated } from "@/screens/Gated";
import { InboxScreen } from "@/screens/InboxScreen";
import { InsightsScreen } from "@/screens/InsightsScreen";
import { NewWorkItemScreen } from "@/screens/NewWorkItemScreen";
import { NodesScreen } from "@/screens/NodesScreen";
import { NotificationsScreen } from "@/screens/NotificationsScreen";
import { PlanReviewScreen } from "@/screens/PlanReviewScreen";
import { ReviewQueueScreen } from "@/screens/ReviewQueueScreen";
import { RUN_TABS, RunDetailScreen, type RunTab } from "@/screens/RunDetailScreen";
import { RunsScreen } from "@/screens/RunsScreen";
import { RunnersScreen } from "@/screens/SettingsScreens";
import { TeamPolicyScreen } from "@/screens/TeamPolicyScreen";
import { TeamScreen } from "@/screens/TeamScreen";
import { WorkflowsScreen } from "@/screens/WorkflowsScreen";
import { WorkItemsScreen } from "@/screens/WorkItemsScreen";
import { Shell } from "@/shell/Shell";

const rootRoute = createRootRoute({ component: Shell });

const inboxRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: InboxScreen,
});

const runsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/runs",
  validateSearch: (s: Record<string, unknown>): { view?: "board" | "table" } =>
    s.view === "table" ? { view: "table" } : {},
  component: RunsScreen,
});

const runRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/runs/$runId",
  validateSearch: (s: Record<string, unknown>): { tab?: RunTab } =>
    typeof s.tab === "string" && (RUN_TABS as readonly string[]).includes(s.tab)
      ? { tab: s.tab as RunTab }
      : {},
  component: RunDetailScreen,
});

/** Plan review is its own screen (§8): the plan, line comments, and a decision bound to its hash. */
const planRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/runs/$runId/plan",
  // A verify-only server runs no agents: no plan to review
  component: gated(PlanReviewScreen, "agents", "Plan review"),
});

/**
 * Connections: the servers, the grants and the Connect flow (`?connect=<server>` opens it for
 * that server; `&scope=own|team`, from a blocked run, is whose grant that run needs). In team mode
 * your grants and the team's; in solo mode over the API (P2-F57) the one grant this machine's runs
 * use, connected with no choice of scope. The solo fixture demo keeps Phase 1's placeholder.
 */
const connectionsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/connections",
  validateSearch: (s: Record<string, unknown>): { connect?: string; scope?: "own" | "team" } =>
    typeof s.connect === "string" && /^[a-z][a-z0-9-]{0,62}$/.test(s.connect)
      ? {
          connect: s.connect,
          ...(s.scope === "own" || s.scope === "team" ? { scope: s.scope } : {}),
        }
      : {},
  component: function Connections() {
    const { connect, scope } = connectionsRoute.useSearch();
    return <ConnectionsRoute connect={connect} scope={scope} />;
  },
});

const page = <P extends string>(path: P, component: () => React.ReactNode) =>
  createRoute({ getParentRoute: () => rootRoute, path, component });

const routeTree = rootRoute.addChildren([
  inboxRoute,
  runsRoute,
  runRoute,
  planRoute,
  page("/work-items", gated(WorkItemsScreen, "workItems", "Work items")),
  page("/work-items/new", gated(NewWorkItemScreen, "workItems", "New work item")),
  page("/workflows", gated(WorkflowsScreen, "workflows", "Workflows")),
  page("/review", gated(ReviewQueueScreen, "catalog", "Review queue")),
  page("/insights", gated(InsightsScreen, "ledger", "Insights")),
  page("/runners", gated(RunnersScreen, "catalog", "Runners")),
  connectionsRoute,
  // Phase 2, team mode (each screen says so in solo mode)
  page("/team", TeamScreen),
  page("/nodes", NodesScreen),
  page("/notifications", () => <NotificationsScreen />),
  page("/context", ContextScreen),
  page("/context/$recordId", ContextRecordScreen),
  // Phase 2 Wave 4
  page("/policy", TeamPolicyScreen),
  page("/budgets", BudgetsScreen),
  page("/findings/$reportId", FindingsReportScreen),
]);

export const router = createRouter({ routeTree, defaultPreload: false });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

export { runRoute, runsRoute };
