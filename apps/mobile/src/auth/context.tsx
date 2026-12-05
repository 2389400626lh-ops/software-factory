import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import {
  createMobileFetch,
  createSecureSessionStorage,
  generateMobileDeviceId,
} from "../platform/secure-store.ts";
import {
  createMobileAuthController,
  type MobileAuthController,
  type MobileAuthOptions,
} from "./controller.ts";

const storage = createSecureSessionStorage();

function createNativeAuth(onSignedOut?: MobileAuthOptions["onSignedOut"]) {
  return createMobileAuthController({
    storage,
    fetch: createMobileFetch(),
    generateDeviceId: generateMobileDeviceId,
    allowLoopbackHttp: __DEV__,
    ...(onSignedOut ? { onSignedOut } : {}),
  });
}

// Routes share this controller until the root layout mounts its own provider.
const defaultAuth = createNativeAuth();
const SessionContext = createContext<MobileAuthController>(defaultAuth);

export function MobileSessionProvider({
  children,
  onSignedOut,
}: {
  children: ReactNode;
  onSignedOut?: MobileAuthOptions["onSignedOut"];
}) {
  const [controller] = useState(() => createNativeAuth(onSignedOut));
  useEffect(() => {
    void controller.hydrate();
  }, [controller]);
  return <SessionContext.Provider value={controller}>{children}</SessionContext.Provider>;
}

export function useMobileSession() {
  const controller = useContext(SessionContext);
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  useEffect(() => {
    if (controller === defaultAuth) void controller.hydrate();
  }, [controller]);
  return { state, controller };
}
