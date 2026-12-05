import { parseMobileLoginRequest } from "@agentrail/contracts";
import { uuid } from "expo";
import Constants from "expo-constants";
import { Redirect, Stack } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { useRef, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useMobileSession } from "../../src/auth/context.tsx";
import { normalizeServerOrigin } from "../../src/auth/controller.ts";
import { useMobileTheme } from "../../src/ui/theme.ts";

const config = Constants.expoConfig?.extra;
const configuredOrigin =
  typeof config?.serverOrigin === "string" &&
  config.serverOrigin !== "https://factory.example.invalid"
    ? config.serverOrigin
    : "";
const presets = [
  {
    label: "Production",
    origin:
      process.env.EXPO_PUBLIC_PRODUCTION_SERVER_ORIGIN ??
      (config?.appEnvironment === "production" ? configuredOrigin : ""),
  },
  {
    label: "Staging",
    origin:
      process.env.EXPO_PUBLIC_STAGING_SERVER_ORIGIN ??
      (config?.appEnvironment === "staging" ? configuredOrigin : ""),
  },
];

function randomSsoBytes(): Uint8Array {
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    return globalThis.crypto.getRandomValues(new Uint8Array(32));
  }
  // Each native v4 UUID supplies 14 full random bytes after discarding the version and variant.
  const bytes = new Uint8Array(32);
  let offset = 0;
  while (offset < bytes.length) {
    const hex = uuid.v4().replaceAll("-", "");
    for (let i = 0; i < 16 && offset < bytes.length; i++) {
      if (i === 6 || i === 8) continue;
      bytes[offset++] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
  }
  return bytes;
}

export default function LoginScreen() {
  const { state, controller } = useMobileSession();
  const { colors, styles } = useMobileTheme();
  const [origin, setOrigin] = useState(
    configuredOrigin || presets[0]?.origin || presets[1]?.origin || "",
  );
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string>();
  const [providers, setProviders] = useState<{ id: string; label: string }[]>([]);
  const [ssoUnavailable, setSsoUnavailable] = useState(false);
  const [ssoBusy, setSsoBusy] = useState(false);
  const ssoPending = useRef(false);
  const busy = state.status === "signing_in" || ssoBusy;
  const editable = state.status === "signed_out" && !busy;
  const platform = Platform.OS === "ios" ? "ios" : "android";
  const deviceName =
    Platform.OS === "ios" ? (Platform.isPad ? "iPad" : "iPhone") : "Android device";

  function changeOrigin(value: string) {
    setOrigin(value);
    setError(undefined);
    setProviders([]);
    setSsoUnavailable(false);
  }

  function selectedOrigin() {
    const serverOrigin = normalizeServerOrigin(origin, __DEV__);
    if (!serverOrigin) {
      setError(
        __DEV__
          ? "Enter an HTTPS server origin or an HTTP loopback address."
          : "Enter an HTTPS server origin, for example https://factory.example.",
      );
    }
    return serverOrigin;
  }

  async function submit() {
    if (!editable || ssoPending.current) return;
    const serverOrigin = selectedOrigin();
    if (!serverOrigin) return;
    const fields = parseMobileLoginRequest({
      email,
      password,
      deviceName,
      platform,
      deviceId: "pending",
    });
    if (!fields) {
      setError("Enter a valid email address and password.");
      return;
    }
    setError(undefined);
    const result = await controller.signIn({
      serverOrigin,
      email: fields.email,
      password,
      deviceName,
      platform,
    });
    if (result.ok) {
      setPassword("");
      return;
    }
    switch (result.error.status) {
      case 429:
        setError("Too many sign-in attempts. Wait a few minutes and try again.");
        break;
      case 401:
        setError("The email or password was incorrect.");
        break;
      case 403:
        setError(
          "This account can’t sign in with a password. Check your organization’s sign-in requirements.",
        );
        break;
      default:
        setError(
          result.error.code === "session_storage"
            ? result.error.message
            : "Couldn’t sign in. Check the server address and your connection, then try again.",
        );
    }
  }

  async function submitSso(providerId?: string) {
    if (!editable || ssoPending.current) return;
    const serverOrigin = selectedOrigin();
    if (!serverOrigin) return;
    ssoPending.current = true;
    setSsoBusy(true);
    setError(undefined);
    try {
      if (!providerId) {
        const result = await controller.listSsoProviders(serverOrigin);
        if (!result.ok) {
          if (result.error.code === "sso_unavailable") setSsoUnavailable(true);
          else setError(result.error.message);
          return;
        }
        const [first, ...others] = result.value;
        if (!first) {
          setSsoUnavailable(true);
          return;
        }
        if (others.length > 0) {
          setProviders(result.value);
          return;
        }
        providerId = first.id;
      }
      const result = await controller.signInWithSso({
        serverOrigin,
        providerId,
        deviceName,
        platform,
        randomBytes: randomSsoBytes,
        openAuthSession: async (authorizeUrl, redirectUri) => {
          const session = await WebBrowser.openAuthSessionAsync(authorizeUrl, redirectUri);
          return session.type === "success" ? session.url : undefined;
        },
      });
      if (result.ok) setPassword("");
      else if (result.error.code === "sso_unavailable") setSsoUnavailable(true);
      else if (result.error.code !== "sso_canceled") setError(result.error.message);
    } finally {
      ssoPending.current = false;
      setSsoBusy(false);
    }
  }

  if (state.status === "signed_in") return <Redirect href="/(tabs)" />;

  return (
    <SafeAreaView style={styles.screen}>
      <Stack.Screen options={{ headerShown: false }} />
      <KeyboardAvoidingView
        style={styles.grow}
        behavior={platform === "ios" ? "padding" : undefined}
      >
        <ScrollView
          contentContainerStyle={[styles.content, { flexGrow: 1, justifyContent: "center" }]}
          keyboardShouldPersistTaps="handled"
        >
          <View style={{ gap: 4 }}>
            <Text style={styles.label}>AgentRail Factory</Text>
            <Text accessibilityRole="header" style={styles.title}>
              Sign in
            </Text>
          </View>
          {state.status === "hydrating" ? (
            <ActivityIndicator color={colors.accent} accessibilityLabel="Restoring session" />
          ) : state.status === "restore_error" ? (
            <View style={styles.card}>
              <Text accessibilityRole="alert" style={styles.error}>
                {state.message}
              </Text>
              <Pressable
                accessibilityRole="button"
                style={[styles.button, styles.primary]}
                onPress={() => void controller.hydrate()}
              >
                <Text style={styles.buttonLabel}>Try again</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                style={[styles.button, styles.secondary]}
                onPress={() => void controller.forgetSession()}
              >
                <Text style={styles.secondaryLabel}>Sign out of this server</Text>
              </Pressable>
            </View>
          ) : (
            <View style={styles.card}>
              <Text style={styles.label}>Server URL</Text>
              <View style={styles.row}>
                {presets.map((preset) => {
                  const selected = !!preset.origin && origin === preset.origin;
                  return (
                    <Pressable
                      key={preset.label}
                      accessibilityRole="button"
                      accessibilityState={{ selected, disabled: busy }}
                      style={[
                        styles.button,
                        styles.grow,
                        selected ? styles.primary : styles.secondary,
                      ]}
                      disabled={busy}
                      onPress={() => {
                        changeOrigin(preset.origin);
                        if (!preset.origin)
                          setError(`Enter your ${preset.label.toLowerCase()} server URL.`);
                      }}
                    >
                      <Text style={selected ? styles.buttonLabel : styles.secondaryLabel}>
                        {preset.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <TextInput
                accessibilityLabel="Server URL"
                autoCapitalize="none"
                autoCorrect={false}
                editable={editable}
                keyboardType="url"
                placeholder="https://factory.example"
                placeholderTextColor={colors.muted}
                style={styles.input}
                value={origin}
                onChangeText={changeOrigin}
              />
              <Text style={styles.label}>Email</Text>
              <TextInput
                accessibilityLabel="Email"
                autoCapitalize="none"
                autoComplete="email"
                autoCorrect={false}
                editable={editable}
                keyboardType="email-address"
                style={styles.input}
                value={email}
                onChangeText={setEmail}
              />
              <Text style={styles.label}>Password</Text>
              <TextInput
                accessibilityLabel="Password"
                autoComplete="current-password"
                editable={editable}
                secureTextEntry
                style={styles.input}
                value={password}
                onChangeText={setPassword}
                onSubmitEditing={() => void submit()}
              />
              {(error ?? (state.status === "signed_out" && state.message)) && (
                <Text
                  accessibilityRole="alert"
                  accessibilityLiveRegion="polite"
                  style={styles.error}
                >
                  {error ?? (state.status === "signed_out" && state.message)}
                </Text>
              )}
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ busy: busy && !ssoBusy, disabled: busy }}
                style={({ pressed }) => [styles.button, styles.primary, pressed && styles.pressed]}
                disabled={busy}
                onPress={() => void submit()}
              >
                {busy && !ssoBusy ? (
                  <ActivityIndicator color={colors.onAccent} accessibilityLabel="Signing in" />
                ) : (
                  <Text style={styles.buttonLabel}>Sign in</Text>
                )}
              </Pressable>
              {ssoUnavailable ? (
                <Text accessibilityLiveRegion="polite" style={styles.muted}>
                  Workspace SSO is unavailable on this server.
                </Text>
              ) : providers.length > 0 ? (
                <>
                  <Text accessibilityRole="header" style={styles.label}>
                    Choose a Workspace SSO provider
                  </Text>
                  {providers.map(({ id, label }) => (
                    <Pressable
                      key={id}
                      accessibilityRole="button"
                      accessibilityLabel={`Sign in with ${label}`}
                      accessibilityState={{ disabled: busy }}
                      disabled={busy}
                      style={[styles.button, styles.secondary, busy && styles.disabled]}
                      onPress={() => void submitSso(id)}
                    >
                      <Text style={styles.secondaryLabel}>{label}</Text>
                    </Pressable>
                  ))}
                </>
              ) : (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ busy: ssoBusy, disabled: busy }}
                  disabled={busy}
                  style={[styles.button, styles.secondary, busy && styles.disabled]}
                  onPress={() => void submitSso()}
                >
                  {ssoBusy ? (
                    <ActivityIndicator
                      color={colors.accent}
                      accessibilityLabel="Starting Workspace SSO"
                    />
                  ) : (
                    <Text style={styles.secondaryLabel}>Sign in with Workspace SSO</Text>
                  )}
                </Pressable>
              )}
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
