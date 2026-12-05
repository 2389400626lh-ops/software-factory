import { Stack } from "expo-router";
import { useMemo, useState } from "react";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { MobileSessionProvider, useMobileSession } from "../src/auth/context.tsx";
import { MobileNotificationsProvider } from "../src/notifications/context.tsx";
import { createNotificationsController } from "../src/notifications/controller.ts";
import { nativePush, serverOrigin } from "../src/notifications/native.ts";
import { MobileReviewRuntimeProvider } from "../src/review/context.tsx";

function AppStack() {
  const { state } = useMobileSession();
  const session = state.status === "signed_in" ? state : null;
  const client = session?.workspaceClient;
  const workspaceId = session?.activeWorkspace?.id;
  const origin = session?.serverOrigin;
  const deviceSessionId = session?.deviceSessionId;
  const review = useMemo(
    () =>
      client && workspaceId && origin && deviceSessionId
        ? { client, workspaceId, serverOrigin: origin, deviceSessionId }
        : null,
    [client, workspaceId, origin, deviceSessionId],
  );
  const stack = (
    <Stack screenOptions={{ title: "AgentRail Factory" }}>
      <Stack.Protected guard={state.status === "hydrating"}>
        <Stack.Screen name="index" options={{ headerShown: false }} />
      </Stack.Protected>
      <Stack.Protected guard={!session && state.status !== "hydrating"}>
        <Stack.Screen name="(auth)/login" options={{ headerShown: false }} />
      </Stack.Protected>
      <Stack.Protected guard={!!session}>
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="runs/[runId]" />
      </Stack.Protected>
    </Stack>
  );
  return review ? (
    <MobileReviewRuntimeProvider value={review}>{stack}</MobileReviewRuntimeProvider>
  ) : (
    stack
  );
}

export default function RootLayout() {
  const [notifications] = useState(() => createNotificationsController(nativePush, serverOrigin));
  return (
    <SafeAreaProvider>
      <MobileSessionProvider
        onSignedOut={({ client, deviceId, activeWorkspace }) =>
          notifications.unregisterOnSignOut(
            activeWorkspace ? { client, deviceId, workspaceId: activeWorkspace.id } : null,
          )
        }
      >
        <MobileNotificationsProvider controller={notifications}>
          <AppStack />
        </MobileNotificationsProvider>
      </MobileSessionProvider>
    </SafeAreaProvider>
  );
}
