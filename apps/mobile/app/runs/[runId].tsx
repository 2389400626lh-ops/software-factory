import { MOBILE_RUN_ID_PATTERN } from "@agentrail/contracts";
import { Stack, useLocalSearchParams } from "expo-router";
import { StyleSheet, Text } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useMobileReviewRuntime } from "../../src/review/context.tsx";
import { RunReviewScreen } from "../../src/review/RunReviewScreen.tsx";

export default function RunRoute() {
  const { runId } = useLocalSearchParams<{ runId?: string }>();
  const runtime = useMobileReviewRuntime();
  const validRun = typeof runId === "string" && MOBILE_RUN_ID_PATTERN.test(runId);

  return (
    <>
      <Stack.Screen options={{ title: "Run review" }} />
      {validRun && runtime ? (
        <RunReviewScreen runId={runId} runtime={runtime} />
      ) : (
        <SafeAreaView edges={["bottom", "left", "right"]} style={styles.screen}>
          <Text accessibilityRole="alert" style={styles.message}>
            {validRun ? "Sign in to a workspace to review this run." : "This run link is invalid."}
          </Text>
        </SafeAreaView>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, padding: 16, backgroundColor: "#F4F7FB" },
  message: { color: "#3E5169", fontSize: 16 },
});
