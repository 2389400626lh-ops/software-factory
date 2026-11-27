import { createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { gated } from "@/screens/Gated";
import { InboxScreen } from "@/screens/InboxScreen";
import { InsightsScreen } from "@/screens/InsightsScreen";
import { NewWorkItemScreen } from "@/screens/NewWorkItemScreen";
import { NodesScreen } from "@/screens/NodesScreen";
import { PlanReviewScreen } from "@/screens/PlanReviewScreen";
import { ReviewQueueScreen } from "@/screens/ReviewQueueScreen";
import { RUN_TABS, RunDetailScreen, type RunTab } from "@/screens/RunDetailScreen";
import { RunsScreen } from "@/screens/RunsScreen";
import { ConnectionsScreen, RunnersScreen } from "@/screens/SettingsScreens";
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
  page("/connections", gated(ConnectionsScreen, "catalog", "Connections")),
  // Phase 2, team mode (each screen says so in solo mode)
  page("/team", TeamScreen),
  page("/nodes", NodesScreen),
]);

export const router = createRouter({ routeTree, defaultPreload: false });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

export { runRoute, runsRoute };
