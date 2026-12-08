// The Mac app's logic, kept free of the shell's APIs so it runs and is tested on Bun and Node.
// The Electrobun main process (../shell/src/bun/index.ts) wires it to the window, the menu bar
// and notifications.
export {
  type DeepLink,
  dispatchDeepLink,
  parseDeepLink,
  runLink,
  URL_SCHEME,
} from "./deep-link.ts";
export {
  clearHostedSession,
  createMacDeviceId,
  type FetchFn,
  type HostedProbeFailure,
  type HostedProbeResult,
  type HostedSession,
  type HostedTransportOptions,
  hostedLogin,
  hostedLogout,
  hostedRefresh,
  hostedTransport,
  hostedWindowPath,
  hostedWorkspaces,
  normalizeHostedOrigin,
  probeHostedServer,
  readHostedSession,
  writeHostedSession,
} from "./hosted.ts";
export {
  type InboxUpdate,
  type InboxWatch,
  inboxTracker,
  type WatchOptions,
  type WatchState,
  watchInbox,
} from "./inbox.ts";
export { type LogFile, logFile } from "./log-file.ts";
export {
  type LoginItemApi,
  type LoginItemOutcome,
  type LoginItemStatus,
  loginItemStatus,
  reconcileLoginItem,
} from "./login-item.ts";
export {
  type NotificationRouter,
  type NotificationRouterOptions,
  notificationRouter,
  type SavedTarget,
  safePath,
} from "./notifications.ts";
export { engineLine, menuTitle, type Notice, noticeFor, notificationFor } from "./present.ts";
export { runnerEnrollment } from "./runner-enrollment.ts";
export { type SseMessage, sseParser } from "./sse.ts";
export {
  type ChildLike,
  type EngineProtocol,
  type EngineState,
  type EngineStatus,
  type EngineSupervisor,
  nodeSpawn,
  parseReady,
  type Ready,
  type Spawn,
  type SupervisorOptions,
  superviseEngine,
} from "./supervisor.ts";
