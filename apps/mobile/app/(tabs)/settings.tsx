import type { MobileSessionSummary } from "@agentrail/contracts";
import Constants from "expo-constants";
import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Alert, Linking, Pressable, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useMobileSession } from "../../src/auth/context.tsx";
import { useMobileNotifications } from "../../src/notifications/context.tsx";
import { useMobileTheme } from "../../src/ui/theme.ts";

function lastUsed(date: string) {
  return new Date(date).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export default function SettingsScreen() {
  const { state, controller } = useMobileSession();
  const notifications = useMobileNotifications();
  const { colors, styles } = useMobileTheme();
  const [loading, setLoading] = useState(true);
  const [busyDevice, setBusyDevice] = useState<string>();
  const [error, setError] = useState<string>();
  const session = state.status === "signed_in" ? state : null;
  const deviceSessionId = session?.deviceSessionId;

  const loadSessions = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    const result = await controller.listSessions();
    if (!result.ok) setError("Couldn’t load device sessions.");
    setLoading(false);
  }, [controller]);

  useEffect(() => {
    if (deviceSessionId) void loadSessions();
  }, [deviceSessionId, loadSessions]);

  if (!session) return null;
  const busy = busyDevice !== undefined || session.signingOut;

  function confirmRevoke(device: MobileSessionSummary) {
    const current = device.deviceSessionId === deviceSessionId;
    Alert.alert(
      current ? "Revoke this device?" : `Revoke ${device.deviceName}?`,
      current ? "You’ll be signed out on this device." : "This device will need to sign in again.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Revoke",
          style: "destructive",
          onPress: () => {
            setBusyDevice(device.deviceSessionId);
            setError(undefined);
            void controller.revokeSession(device.deviceSessionId).then((result) => {
              if (!result.ok) setError("Couldn’t revoke the device session. Try again.");
              setBusyDevice(undefined);
            });
          },
        },
      ],
    );
  }

  return (
    <SafeAreaView style={styles.screen} edges={["top", "left", "right"]}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={styles.title}>
          Settings
        </Text>
        <View style={styles.card}>
          <Text accessibilityRole="header" style={styles.heading}>
            Account
          </Text>
          <Text style={styles.label}>{session.user.name}</Text>
          <Text style={styles.body}>{session.user.email}</Text>
          <Text style={styles.muted}>{session.serverOrigin}</Text>
          <Text style={styles.label}>Current workspace</Text>
          <Text style={styles.body}>
            {session.activeWorkspace?.name ?? "No workspace selected"}
          </Text>
          {session.activeWorkspace && (
            <Text style={[styles.muted, { textTransform: "capitalize" }]}>
              {session.activeWorkspace.role}
            </Text>
          )}
        </View>
        <View style={styles.card}>
          <Text accessibilityRole="header" style={styles.heading}>
            Active device sessions
          </Text>
          {loading && (
            <ActivityIndicator accessibilityLabel="Loading device sessions" color={colors.accent} />
          )}
          {!loading && !error && session.sessions.length === 0 && (
            <Text style={styles.muted}>No active device sessions.</Text>
          )}
          {session.sessions.map((device) => (
            <View
              key={device.deviceSessionId}
              style={[
                styles.row,
                { borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 10 },
              ]}
            >
              <View style={[styles.grow, { gap: 3 }]}>
                <Text style={styles.label}>{device.deviceName}</Text>
                {device.deviceSessionId === deviceSessionId && (
                  <Text style={[styles.muted, { color: colors.accent }]}>This device</Text>
                )}
                <Text style={styles.muted}>
                  {device.platform === "ios" ? "iOS" : "Android"} · Last used{" "}
                  {lastUsed(device.lastUsedAt)}
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Revoke ${device.deviceName}`}
                accessibilityState={{ disabled: busy, busy: busyDevice === device.deviceSessionId }}
                style={[styles.button, styles.destructive, busy && styles.disabled]}
                disabled={busy}
                onPress={() => confirmRevoke(device)}
              >
                <Text style={styles.destructiveLabel}>Revoke</Text>
              </Pressable>
            </View>
          ))}
          {error && (
            <>
              <Text accessibilityRole="alert" style={styles.error}>
                {error}
              </Text>
              <Pressable
                accessibilityRole="button"
                style={[styles.button, styles.secondary]}
                disabled={busy || loading}
                onPress={() => void loadSessions()}
              >
                <Text style={styles.secondaryLabel}>Reload sessions</Text>
              </Pressable>
            </>
          )}
        </View>
        <View style={styles.card}>
          <Text accessibilityRole="header" style={styles.heading}>
            Notifications
          </Text>
          <Text style={styles.muted}>
            {notifications.permission === "granted"
              ? "Permission granted."
              : notifications.permission === "denied"
                ? "Permission denied. You can change this in your device settings."
                : notifications.permission === "undetermined"
                  ? "Permission hasn’t been requested."
                  : "Permission unavailable."}
          </Text>
          {notifications.error && (
            <Text accessibilityRole="alert" style={styles.error}>
              {notifications.error}
            </Text>
          )}
          {(notifications.permission !== "granted" || notifications.error) && (
            <Pressable
              accessibilityRole="button"
              disabled={busy || notifications.busy || !session.activeWorkspace}
              accessibilityState={{
                disabled: busy || notifications.busy || !session.activeWorkspace,
                busy: notifications.busy,
              }}
              style={[styles.button, styles.secondary]}
              onPress={
                notifications.permission === "denied"
                  ? () => void Linking.openSettings()
                  : notifications.enable
              }
            >
              <Text style={styles.secondaryLabel}>
                {notifications.busy
                  ? "Checking notifications…"
                  : notifications.permission === "denied"
                    ? "Open Notification Settings"
                    : "Enable Push Notifications"}
              </Text>
            </Pressable>
          )}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: busy, busy: session.signingOut }}
          style={[styles.button, styles.destructive, busy && styles.disabled]}
          disabled={busy}
          onPress={() => void controller.signOut()}
        >
          <Text style={styles.destructiveLabel}>
            {session.signingOut ? "Signing out…" : "Sign out"}
          </Text>
        </Pressable>
        {Constants.expoConfig?.version && (
          <Text style={[styles.muted, { textAlign: "center" }]}>
            AgentRail Factory {Constants.expoConfig.version}
          </Text>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
