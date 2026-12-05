import type {
  MobileAuthResponse,
  MobileLoginRequest,
  MobileSessionSummary,
  MobileUserSummary,
  MobileWorkspaceSummary,
} from "@agentrail/contracts";
import {
  type ClientOptions,
  type FactoryClient,
  HostedMobileClient,
  type Result,
} from "@agentrail/sdk";
import {
  ensureDeviceId,
  type MobileDeviceIdStorage,
  type MobileSession,
  type MobileSessionStorage,
} from "../model/session-store.ts";

type SignedIn = {
  status: "signed_in";
  user: MobileUserSummary;
  workspaces: readonly MobileWorkspaceSummary[];
  activeWorkspace: MobileWorkspaceSummary | null;
  serverOrigin: string;
  deviceId: string;
  deviceSessionId: string;
  client: HostedMobileClient;
  workspaceClient: FactoryClient | null;
  sessions: readonly MobileSessionSummary[];
  signingOut: boolean;
};

export type MobileAuthState =
  | { status: "hydrating" | "signing_in" }
  | { status: "restore_error"; message: string }
  | { status: "signed_out"; message?: string }
  | SignedIn;

export interface MobileAuthOptions {
  storage: MobileSessionStorage & MobileDeviceIdStorage;
  generateDeviceId: () => string;
  allowLoopbackHttp?: boolean;
  fetch?: ClientOptions["fetch"];
  /** Called while the session can still authorize cleanup such as push device removal. */
  onSignedOut?: (session: SignedIn) => void | Promise<void>;
}

type SignIn = Omit<MobileLoginRequest, "deviceId"> & { serverOrigin: string };
type Connection = {
  client: HostedMobileClient;
  session: MobileSession | null;
  writes: Promise<void>;
  revoked: Set<string>;
  clearing: boolean;
};

const expiredMessage = "Session expired — please sign in again";

export function normalizeServerOrigin(
  input: string,
  allowLoopbackHttp = false,
): string | undefined {
  const value = input.trim();
  if (!/^https?:\/\/[^\s/?#\\@%]+\/?$/i.test(value)) return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return url.origin;
    if (
      allowLoopbackHttp &&
      /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?\/?$/i.test(value)
    ) {
      return url.origin;
    }
  } catch {
    return;
  }
}

function failure(message: string, code: string): Result<never> {
  return { ok: false, error: { message, code } };
}

const unavailable = () =>
  failure("A session operation is already in progress.", "session_unavailable");

export function createMobileAuthController(options: MobileAuthOptions) {
  const { storage } = options;
  let state: MobileAuthState = { status: "hydrating" };
  let current: Connection | undefined;
  let hydration: Promise<void> | undefined;
  const listeners = new Set<() => void>();

  function publish(next: MobileAuthState) {
    state = next;
    for (const listener of listeners) listener();
  }

  function finish(connection: Connection, message?: string) {
    if (current !== connection) return;
    current = undefined;
    publish({ status: "signed_out", ...(message ? { message } : {}) });
  }

  // Serialize token rotation, workspace selection and clearing so each write uses the latest pair.
  function write(connection: Connection, update: () => Promise<void>) {
    const pending = connection.writes.then(() => (current === connection ? update() : undefined));
    connection.writes = pending.catch(() => {});
    return pending;
  }

  function clear(connection: Connection) {
    connection.clearing = true;
    return write(connection, async () => {
      connection.session = null;
      await storage.clear();
    });
  }

  function connect(serverOrigin: string, deviceId: string, saved: MobileSession | null) {
    const connection: Connection = {
      session: saved,
      writes: Promise.resolve(),
      revoked: new Set(),
      clearing: false,
      client: new HostedMobileClient({
        baseUrl: serverOrigin,
        fetch: (input, init) => {
          if (current !== connection || connection.clearing) {
            return Promise.reject(new Error("Session ended"));
          }
          return (options.fetch ?? globalThis.fetch)(input, init);
        },
        getTokens: () => connection.session?.tokens,
        setTokens: (tokens) =>
          write(connection, async () => {
            if (connection.clearing) throw new Error("Session ended");
            const next = {
              serverOrigin,
              deviceId,
              activeWorkspaceId: connection.session?.activeWorkspaceId ?? null,
              tokens,
            };
            connection.session = next;
            await storage.save(next);
          }),
        clearTokens: () => clear(connection),
        onSessionRevoked: () => finish(connection, expiredMessage),
      }),
    };
    current = connection;
    return connection;
  }

  async function establish(connection: Connection, response: MobileAuthResponse) {
    const { user, workspaces, activeWorkspace: preferred } = response;
    const session = connection.session;
    if (!session) throw new Error("Missing session after authentication");
    const activeWorkspace =
      workspaces.find(({ id }) => id === session.activeWorkspaceId) ??
      workspaces.find(({ id }) => id === preferred?.id) ??
      workspaces[0] ??
      null;
    const activeWorkspaceId = activeWorkspace?.id ?? null;
    if (session.activeWorkspaceId !== activeWorkspaceId) {
      const next = { ...session, activeWorkspaceId };
      await storage.save(next);
      connection.session = next;
    }
    publish({
      status: "signed_in",
      user,
      workspaces,
      activeWorkspace,
      serverOrigin: session.serverOrigin,
      deviceId: session.deviceId,
      deviceSessionId: session.tokens.deviceSessionId,
      client: connection.client,
      workspaceClient: activeWorkspaceId ? connection.client.forWorkspace(activeWorkspaceId) : null,
      sessions: [],
      signingOut: false,
    });
  }

  async function restore() {
    try {
      const saved = await storage.load();
      if (!saved) {
        publish({ status: "signed_out" });
        return;
      }
      const serverOrigin = normalizeServerOrigin(saved.serverOrigin, options.allowLoopbackHttp);
      if (!serverOrigin) {
        await storage.clear();
        publish({
          status: "signed_out",
          message: "The saved server address is invalid. Please sign in again.",
        });
        return;
      }
      const connection = connect(serverOrigin, saved.deviceId, saved);
      // Refresh returns the account and current memberships without storing them alongside the tokens.
      const result = await connection.client.refresh();
      if (current !== connection) return;
      if (!result.ok) throw new Error("Could not restore session");
      await establish(connection, result.value);
    } catch {
      current = undefined;
      publish({
        status: "restore_error",
        message: "Couldn’t restore your session. Check your connection and try again.",
      });
    }
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    hydrate(): Promise<void> {
      if (hydration) return hydration;
      if (state.status !== "hydrating" && state.status !== "restore_error")
        return Promise.resolve();
      hydration = Promise.resolve()
        .then(restore)
        .finally(() => {
          hydration = undefined;
        });
      publish({ status: "hydrating" });
      return hydration;
    },
    async signIn({ serverOrigin: input, ...login }: SignIn): Promise<Result<void>> {
      if (state.status !== "signed_out") return unavailable();
      const serverOrigin = normalizeServerOrigin(input, options.allowLoopbackHttp);
      if (!serverOrigin) return failure("Enter a valid HTTPS server origin.", "invalid_origin");
      publish({ status: "signing_in" });
      try {
        const deviceId = await ensureDeviceId(storage, options.generateDeviceId);
        const connection = connect(serverOrigin, deviceId, null);
        const result = await connection.client.login({ ...login, deviceId });
        if (!result.ok) {
          finish(connection);
          return result;
        }
        try {
          await establish(connection, result.value);
        } catch (error) {
          await connection.client.logout();
          throw error;
        }
        return { ok: true, value: undefined };
      } catch {
        current = undefined;
        publish({ status: "signed_out" });
        return failure("Couldn’t save the sign-in on this device.", "session_storage");
      }
    },
    async selectWorkspace(workspaceId: string): Promise<Result<void>> {
      const connection = current;
      if (!connection || state.status !== "signed_in" || state.signingOut) return unavailable();
      const activeWorkspace = state.workspaces.find(({ id }) => id === workspaceId);
      if (!activeWorkspace)
        return failure("You aren’t a member of that workspace.", "not_a_member");
      try {
        await write(connection, async () => {
          if (
            connection.clearing ||
            !connection.session ||
            state.status !== "signed_in" ||
            state.signingOut
          )
            return;
          if (connection.session.activeWorkspaceId === workspaceId) return;
          const next = { ...connection.session, activeWorkspaceId: workspaceId };
          await storage.save(next);
          connection.session = next;
          publish({
            ...state,
            activeWorkspace,
            workspaceClient: connection.client.forWorkspace(workspaceId),
          });
        });
        return current === connection && !connection.clearing
          ? { ok: true, value: undefined }
          : unavailable();
      } catch {
        return failure("Couldn’t save the workspace selection.", "session_storage");
      }
    },
    async forgetSession(): Promise<void> {
      const connection = current;
      current = undefined;
      if (connection) connection.clearing = true;
      try {
        await storage.clear();
      } catch {
        // Still leave restore_error so the user is never trapped on an unreachable server.
      }
      publish({ status: "signed_out" });
    },
    async signOut(): Promise<Result<{ ok: true }>> {
      const connection = current;
      if (!connection || state.status !== "signed_in" || state.signingOut) return unavailable();
      const session = state;
      publish({ ...state, signingOut: true });
      const withTimeout = <T>(work: Promise<T>, fallback: T): Promise<T> =>
        Promise.race([
          work,
          new Promise<T>((resolve) => {
            const timer = setTimeout(() => resolve(fallback), 5_000);
            timer.unref?.();
          }),
        ]);
      try {
        await withTimeout(Promise.resolve(options.onSignedOut?.(session)), undefined);
      } catch {
        // Server logout also removes this device session's push registrations.
      }
      try {
        const result = await withTimeout(
          connection.client.logout(),
          failure("Sign-out timed out; local credentials were cleared.", "timeout"),
        );
        try {
          await clear(connection);
        } catch {
          return failure("Couldn’t clear the session from this device.", "session_storage");
        }
        return result;
      } finally {
        finish(connection);
      }
    },
    async listSessions(): Promise<Result<readonly MobileSessionSummary[]>> {
      const connection = current;
      if (!connection || state.status !== "signed_in" || state.signingOut) return unavailable();
      const result = await connection.client.listSessions();
      if (!result.ok) return result;
      const sessions = result.value.sessions.filter(
        ({ deviceSessionId }) => !connection.revoked.has(deviceSessionId),
      );
      if (current === connection && state.status === "signed_in") publish({ ...state, sessions });
      return { ok: true, value: sessions };
    },
    async revokeSession(deviceSessionId: string): Promise<Result<{ ok: true }>> {
      const connection = current;
      if (!connection || state.status !== "signed_in" || state.signingOut) return unavailable();
      const result = await connection.client.revokeSession(deviceSessionId);
      if (!result.ok || current !== connection || state.status !== "signed_in") return result;
      if (deviceSessionId === state.deviceSessionId) {
        try {
          await clear(connection);
        } catch {
          return failure("Couldn’t clear the session from this device.", "session_storage");
        } finally {
          finish(connection);
        }
      } else {
        connection.revoked.add(deviceSessionId);
        publish({
          ...state,
          sessions: state.sessions.filter((session) => session.deviceSessionId !== deviceSessionId),
        });
      }
      return result;
    },
  };
}

export type MobileAuthController = ReturnType<typeof createMobileAuthController>;
