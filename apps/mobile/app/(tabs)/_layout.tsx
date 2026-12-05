import { Redirect, Stack, Tabs } from "expo-router";
import { ActivityIndicator, View } from "react-native";
import { useMobileSession } from "../../src/auth/context.tsx";
import { useMobileTheme } from "../../src/ui/theme.ts";

export default function TabsLayout() {
  const { state } = useMobileSession();
  const { colors, styles } = useMobileTheme();
  if (state.status === "hydrating") {
    return (
      <View style={[styles.screen, { justifyContent: "center" }]}>
        <ActivityIndicator color={colors.accent} accessibilityLabel="Restoring session" />
      </View>
    );
  }
  if (state.status !== "signed_in") return <Redirect href="/(auth)/login" />;
  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <Tabs
        screenOptions={{
          headerShown: false,
          tabBarStyle: { backgroundColor: colors.surface, borderTopColor: colors.border },
          tabBarActiveTintColor: colors.accent,
          tabBarInactiveTintColor: colors.muted,
          tabBarLabelPosition: "below-icon",
          tabBarIconStyle: { display: "none" },
          tabBarLabelStyle: { fontSize: 14, fontWeight: "600", marginVertical: 8 },
          sceneStyle: { backgroundColor: colors.background },
        }}
      >
        <Tabs.Screen name="index" options={{ title: "Inbox" }} />
        <Tabs.Screen name="settings" options={{ title: "Settings" }} />
      </Tabs>
    </>
  );
}
