import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  ActivityIndicator,
  AppState,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { createMobileStyles, useMobileStyles } from "../ui/theme.ts";
import { ApprovalBar } from "./ApprovalBar.tsx";
import type { MobileReviewRuntime } from "./context.tsx";
import { createRunReviewController, type ReviewDecision } from "./controller.ts";
import { DiffViewer } from "./DiffViewer.tsx";
import { GateEvidenceList } from "./GateEvidenceList.tsx";

export function RunReviewScreen({
  runId,
  runtime,
}: {
  runId: string;
  runtime: MobileReviewRuntime;
}) {
  const { colors, styles } = useMobileStyles(reviewStyles);
  const [draftState, setDraftState] = useState<{
    key: string;
    values: Partial<Record<ReviewDecision, string>>;
  }>({ key: "", values: {} });
  const { client, serverOrigin, deviceSessionId, workspaceId, openWebUrl } = runtime;
  const controller = useMemo(
    () =>
      createRunReviewController({
        runId,
        client,
        serverOrigin,
        deviceSessionId,
        ...(workspaceId ? { workspaceId } : {}),
      }),
    [runId, client, serverOrigin, deviceSessionId, workspaceId],
  );
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const { detail, approval, approvalState } = state;

  useEffect(() => {
    void controller.reload();
  }, [controller]);
  useFocusEffect(
    useCallback(() => {
      if (!detail) return;
      let stream = new AbortController();
      void controller.watch(stream.signal);
      let wasBackground = false;
      const sub = AppState.addEventListener("change", (next) => {
        if (next === "active") {
          if (wasBackground) {
            wasBackground = false;
            stream.abort();
            stream = new AbortController();
            void controller.reload().then(() => {
              if (!stream.signal.aborted) void controller.watch(stream.signal);
            });
          }
        } else {
          wasBackground = true;
          stream.abort();
        }
      });
      return () => {
        sub.remove();
        stream.abort();
      };
    }, [controller, detail]),
  );

  const approvalId = approval?.approvalId;
  const draftKey = approval
    ? `${approval.approvalId}:${approval.bindsTo.map((b) => `${b.name}=${b.hash}`).join(",")}`
    : "";
  const drafts = draftState.key === draftKey ? draftState.values : {};
  const markViewed = useCallback(
    (hash: string) => {
      if (approvalId) controller.markDiffViewed(approvalId, hash);
    },
    [controller, approvalId],
  );

  const run = detail?.run;
  const stale = approvalState?.mode === "stale";
  const risk = run?.riskTier;
  const gates = detail?.evidence[0]?.gates ?? [];
  const previewsAvailable = !stale && !state.loading;

  return (
    <SafeAreaView style={styles.screen} edges={["bottom", "left", "right"]}>
      <ScrollView contentContainerStyle={styles.content}>
        {state.loading && (
          <ActivityIndicator color={colors.accent} accessibilityLabel="Loading run review" />
        )}
        {state.loadError && (
          <View style={styles.statusCard}>
            <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={styles.error}>
              {state.loadError.message}
            </Text>
            <Pressable
              accessibilityRole="button"
              style={styles.retry}
              disabled={state.submitting}
              onPress={() => {
                void controller.reload();
              }}
            >
              <Text style={styles.link}>Retry review</Text>
            </Pressable>
          </View>
        )}
        {run && (
          <>
            <View style={styles.section}>
              <View style={styles.badges}>
                <Text style={styles.statusBadge}>{run.status.replaceAll("_", " ")}</Text>
                <Text
                  style={[
                    styles.riskBadge,
                    risk === "low" ? styles.low : risk === "medium" ? styles.medium : styles.high,
                  ]}
                >
                  {risk ? `${risk} risk` : "Unclassified risk"}
                </Text>
              </View>
              <Text accessibilityRole="header" style={styles.title}>
                {run.workItem.title}
              </Text>
              {detail.workItem?.body && (
                <Text selectable style={styles.body}>
                  {detail.workItem.body}
                </Text>
              )}
              {run.detail && <Text style={styles.body}>{run.detail}</Text>}
            </View>

            {(approval || run.approvals) && (
              <View style={styles.statusCard}>
                <Text accessibilityRole="header" style={styles.sectionHeading}>
                  Approval
                </Text>
                {approval && (
                  <Text style={styles.body}>{approval.status.replaceAll("_", " ")}</Text>
                )}
                {approval?.quorum.length
                  ? approval.quorum.map((group) => (
                      <Text key={group.group} style={styles.body}>
                        {group.group} · {group.approvals}/{group.required} approvals
                      </Text>
                    ))
                  : run.approvals && (
                      <Text style={styles.body}>
                        {run.approvals.received}/{run.approvals.required} approvals
                      </Text>
                    )}
              </View>
            )}

            {run.stages.length > 0 && (
              <View style={styles.section}>
                <Text accessibilityRole="header" style={styles.sectionHeading}>
                  Stage timeline
                </Text>
                <View style={styles.timeline}>
                  {run.stages.map((stage) => (
                    <View key={stage.id} style={styles.stage}>
                      <View
                        style={[
                          styles.dot,
                          stage.state === "failed" && styles.failedDot,
                          stage.state === "done" && styles.doneDot,
                        ]}
                      />
                      <View style={styles.stageInfo}>
                        <Text style={styles.stageName}>{stage.id}</Text>
                        {stage.note && <Text style={styles.body}>{stage.note}</Text>}
                      </View>
                      <Text style={styles.stageState}>{stage.state}</Text>
                    </View>
                  ))}
                </View>
              </View>
            )}

            {previewsAvailable && (
              <View key={state.revision} style={styles.section}>
                <Text accessibilityRole="header" style={styles.sectionHeading}>
                  Verification gates
                </Text>
                <GateEvidenceList gates={gates} loadLog={controller.loadGateLog} />
                {state.artifacts.length > 0 && (
                  <>
                    <Text accessibilityRole="header" style={styles.sectionHeading}>
                      Review artifacts
                    </Text>
                    {state.artifacts.map(({ name, hash, type }) => (
                      <DiffViewer
                        key={hash}
                        artifactHash={hash}
                        artifactName={name}
                        isDiff={type === "text/diff" || type === "git/change" || name === "change"}
                        loadDiff={controller.loadDiff}
                        onDiffViewed={markViewed}
                      />
                    ))}
                  </>
                )}
              </View>
            )}
          </>
        )}
      </ScrollView>
      <ApprovalBar
        key={runId}
        approvalState={approvalState}
        refusal={state.refusal}
        submitting={state.submitting}
        requiresApprovalComment={state.requiresApprovalComment}
        drafts={drafts}
        setDraft={(decision, comment) =>
          setDraftState((current) => ({
            key: draftKey,
            values: { ...(current.key === draftKey ? current.values : {}), [decision]: comment },
          }))
        }
        reload={controller.reload}
        submit={controller.submit}
        openWebUrl={openWebUrl}
      />
    </SafeAreaView>
  );
}

const reviewStyles = createMobileStyles((colors) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.background },
    content: { padding: 16, gap: 20 },
    section: { gap: 10 },
    statusCard: {
      backgroundColor: colors.surface,
      borderRadius: 12,
      borderColor: colors.border,
      borderWidth: 1,
      padding: 12,
      gap: 6,
    },
    title: { color: colors.text, fontSize: 24, fontWeight: "700" },
    sectionHeading: { color: colors.text, fontSize: 18, fontWeight: "700" },
    body: { color: colors.muted, fontSize: 15, lineHeight: 22 },
    badges: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
    statusBadge: {
      color: colors.text,
      backgroundColor: colors.accentSurface,
      borderRadius: 6,
      overflow: "hidden",
      paddingHorizontal: 8,
      paddingVertical: 4,
      textTransform: "capitalize",
      fontWeight: "700",
    },
    riskBadge: {
      borderRadius: 6,
      overflow: "hidden",
      paddingHorizontal: 8,
      paddingVertical: 4,
      textTransform: "capitalize",
      fontWeight: "700",
    },
    low: { color: colors.success, backgroundColor: colors.successSurface },
    medium: { color: colors.warning, backgroundColor: colors.warningSurface },
    high: { color: colors.danger, backgroundColor: colors.dangerSurface },
    timeline: {
      borderLeftColor: colors.border,
      borderLeftWidth: 2,
      marginLeft: 5,
      paddingLeft: 14,
      gap: 12,
    },
    stage: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
    dot: {
      width: 8,
      height: 8,
      borderRadius: 4,
      backgroundColor: colors.muted,
      marginTop: 6,
      marginLeft: -19,
    },
    doneDot: { backgroundColor: colors.success },
    failedDot: { backgroundColor: colors.danger },
    stageInfo: { flex: 1 },
    stageName: { fontWeight: "600", color: colors.text, fontSize: 15 },
    stageState: { color: colors.muted, textTransform: "capitalize" },
    retry: { minHeight: 44, alignSelf: "flex-start", justifyContent: "center" },
    error: { color: colors.danger, fontSize: 15 },
    link: { color: colors.accent, fontWeight: "700" },
  }),
);
