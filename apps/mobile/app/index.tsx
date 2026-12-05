import { Redirect } from "expo-router";
import { ActivityIndicator, View } from "react-native";
import { useMobileSession } from "../src/auth/context.tsx";
import { useMobileTheme } from "../src/ui/theme.ts";

export default function HomeScreen() {
  const { state } = useMobileSession();
  const { colors, styles } = useMobileTheme();
  if (state.status === "hydrating") {
    return (
      <View style={[styles.screen, { justifyContent: "center" }]}>
        <ActivityIndicator color={colors.accent} accessibilityLabel="Restoring session" />
      </View>
    );
  }
  return <Redirect href={state.status === "signed_in" ? "/(tabs)" : "/(auth)/login"} />;
}
