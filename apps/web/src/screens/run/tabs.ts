export const RUN_TABS = [
  "decision",
  "fanout",
  "artifact",
  "gates",
  "approvals",
  "timeline",
  "trace",
  "sandbox",
] as const;
export type RunTab = (typeof RUN_TABS)[number];
