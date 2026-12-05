import { useRouter } from "expo-router";
import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AppState } from "react-native";
import { useMobileSession } from "../auth/context.tsx";
import type { MobileAuthState } from "../auth/controller.ts";
import type { Navigation, NotificationsController, PushPermission } from "./controller.ts";
import { environment, nativePush, platform, watchDeviceToken, watchNavigation } from "./native.ts";

function registration(state: MobileAuthState) {
  if (state.status !== "signed_in" || state.signingOut || !state.activeWorkspace) return;
  return {
    client: state.client,
    deviceId: state.deviceId,
    workspaceId: state.activeWorkspace.id,
    platform,
    environment,
  };
}

interface NotificationsState {
  permission?: PushPermission | undefined;
  error?: string | undefined;
  busy: boolean;
  enable(): void;
}

const Context = createContext<NotificationsState | null>(null);

export function MobileNotificationsProvider({
  controller,
  children,
}: PropsWithChildren<{ controller: NotificationsController }>) {
  const { state, controller: auth } = useMobileSession();
  const router = useRouter();
  const [status, setStatus] = useState<Omit<NotificationsState, "enable">>({ busy: false });
  const operation = useRef(0);
  const workspaceId = state.status === "signed_in" ? state.activeWorkspace?.id : undefined;
  const client = state.status === "signed_in" && !state.signingOut ? state.client : undefined;
  const sync = useCallback(
    async (prompt: boolean, token?: string) => {
      const scope = registration(auth.getSnapshot());
      if (!scope) return;
      const version = ++operation.current;
      setStatus((previous) => ({ ...previous, busy: true, error: undefined }));
      try {
        const permission = await (prompt
          ? controller.requestAndRegister(scope)
          : controller.syncIfGranted(scope, token));
        if (version === operation.current) setStatus({ permission, busy: false });
      } catch {
        const permission = await nativePush.getPermission().catch(() => undefined);
        if (version === operation.current)
          setStatus({ permission, busy: false, error: "Couldn’t sync notifications. Try again." });
      }
    },
    [auth, controller],
  );

  useEffect(() => {
    if (!client || !workspaceId) {
      setStatus({ busy: false });
      return;
    }
    void sync(false);
    const tokens = watchDeviceToken((token) => void sync(false, token));
    const activity = AppState.addEventListener("change", (next) => {
      if (next === "active") void sync(false);
    });
    return () => {
      operation.current++;
      tokens.remove();
      activity.remove();
    };
  }, [client, workspaceId, sync]);

  const navigation = useCallback((): Navigation => {
    const session = auth.getSnapshot();
    const signedIn = session.status === "signed_in" && !session.signingOut;
    return {
      sessionOrigin: signedIn ? session.serverOrigin : null,
      workspaces: signedIn ? session.workspaces : null,
      activeWorkspaceId: signedIn ? (session.activeWorkspace?.id ?? null) : null,
      selectWorkspace: async (id) => (await auth.selectWorkspace(id)).ok,
      navigateToRun(runId, approvalId) {
        const current = auth.getSnapshot();
        if (
          !signedIn ||
          current.status !== "signed_in" ||
          current.signingOut ||
          current.client !== session.client
        )
          return;
        router.push({
          pathname: "/runs/[runId]",
          params: { runId, ...(approvalId ? { approvalId } : {}) },
        });
      },
    };
  }, [auth, router]);

  useEffect(() => {
    // Revocation (including "Revoke this device") bypasses the explicit logout hook.
    let previous = auth.getSnapshot();
    const unsubscribe = auth.subscribe(() => {
      const next = auth.getSnapshot();
      if (previous.status === "signed_in" && next.status !== "signed_in") controller.clearSession();
      previous = next;
    });
    const stop = watchNavigation((input, responseId) => {
      const session = auth.getSnapshot();
      if (session.status === "signed_in" && session.signingOut) return;
      void controller.receive(input, navigation(), responseId);
    });
    return () => {
      unsubscribe();
      stop();
    };
  }, [auth, controller, navigation]);

  useEffect(() => {
    if (client) void controller.resume(navigation());
  }, [client, navigation, controller]);
  const value = useMemo(() => ({ ...status, enable: () => void sync(true) }), [status, sync]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useMobileNotifications() {
  const notifications = useContext(Context);
  if (!notifications) throw new Error("MobileNotificationsProvider is required.");
  return notifications;
}
