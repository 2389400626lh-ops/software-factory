import type { InboxItemKind } from "./generated/inbox-item.ts";

export const HOSTED_MOBILE_ROUTES = {
  login: "/api/hosted/mobile/auth/login",
  refresh: "/api/hosted/mobile/auth/refresh",
  logout: "/api/hosted/mobile/auth/logout",
  sessions: "/api/hosted/mobile/sessions",
  session: "/api/hosted/mobile/sessions/:id",
  pushDevices: "/api/hosted/mobile/push/devices",
  pushDevice: "/api/hosted/mobile/push/devices/:deviceId",
} as const;

export const MOBILE_WORKSPACE_HEADER = "x-factory-workspace";
export type MobilePlatform = "ios" | "android";
export type MobilePushEnvironment = "sandbox" | "production";

export interface MobileLoginRequest {
  email: string;
  password: string;
  deviceId: string;
  deviceName: string;
  platform: MobilePlatform;
}

export interface MobileRefreshRequest {
  refreshToken: string;
}

export interface MobileAuthTokens {
  accessToken: string;
  refreshToken: string;
  /** ISO 8601 UTC expiry of the access token. */
  expiresAt: string;
  deviceSessionId: string;
}

export interface MobileUserSummary {
  id: string;
  email: string;
  name: string;
  createdAt: string;
}

export interface MobileWorkspaceSummary {
  id: string;
  name: string;
  slug: string;
  role: "owner" | "admin" | "maintainer" | "reviewer" | "viewer";
}

export interface MobileAuthResponse extends MobileAuthTokens {
  user: MobileUserSummary;
  workspaces: MobileWorkspaceSummary[];
  activeWorkspace: MobileWorkspaceSummary | null;
}

export interface MobileSessionSummary {
  deviceSessionId: string;
  deviceId: string;
  deviceName: string;
  platform: MobilePlatform;
  createdAt: string;
  lastUsedAt: string;
}

export interface MobileSessionsResponse {
  sessions: MobileSessionSummary[];
}

export interface MobilePushDeviceRegistrationRequest {
  deviceId: string;
  platform: MobilePlatform;
  environment: MobilePushEnvironment;
  token: string;
}

export interface MobilePushDeviceRegistrationResponse {
  deviceId: string;
}

export interface OpaqueMobilePushPayload {
  v: 1;
  workspaceId: string;
  runId: string;
  approvalId?: string;
  kind: InboxItemKind;
}

// A new Inbox kind must be considered here before the contracts package compiles.
const inboxKinds = {
  approval: true,
  stale_approval: true,
  question: true,
  override_request: true,
  inconclusive: true,
  blocked: true,
  returned: true,
} satisfies Record<InboxItemKind, true>;

function isKind(value: unknown): value is InboxItemKind {
  return typeof value === "string" && Object.hasOwn(inboxKinds, value);
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128 && /^[A-Za-z0-9_-]+$/.test(value);
}

/** Parses the decoded JSON application data, after removing the provider envelope. */
export function parseOpaqueMobilePushPayload(value: unknown): OpaqueMobilePushPayload | undefined {
  if (!value || typeof value !== "object") return;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return;

  const required = ["v", "workspaceId", "runId", "kind"];
  const keys = Reflect.ownKeys(value);
  if (!required.every((key) => keys.includes(key))) return;
  for (const key of keys) {
    if (typeof key !== "string" || (key !== "approvalId" && !required.includes(key))) return;
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field?.enumerable || !("value" in field)) return;
  }
  const { v, workspaceId, runId, approvalId, kind } = value as Record<string, unknown>;
  if (v !== 1 || !isId(workspaceId) || !isId(runId) || !isKind(kind)) return;
  if (Object.hasOwn(value, "approvalId")) {
    if (!isId(approvalId)) return;
    return { v, workspaceId, runId, approvalId, kind };
  }
  return { v, workspaceId, runId, kind };
}
