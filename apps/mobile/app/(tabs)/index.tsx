import type { InboxItem, InboxItemKind } from "@agentrail/contracts";
import { useRouter } from "expo-router";
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  AppState,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  SectionList,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useMobileSession } from "../../src/auth/context.tsx";
import { createMobileInboxController } from "../../src/inbox/controller.ts";
import { useMobileTheme } from "../../src/ui/theme.ts";

const kindLabel: Record<InboxItemKind, string> = {
  approval: "Approval requested",
  stale_approval: "Artifact updated",
  override_request: "Override requested",
  question: "Question from the agent",
  inconclusive: "Inconclusive verification",
  blocked: "Blocked",
  returned: "Changes returned",
};

const connectionLabel = {
  connecting: "Connecting",
  live: "Live",
  reconnecting: "Reconnecting",
  paused: "Live updates paused",
  unavailable: "Live updates unavailable",
  stopped: "Live updates ended",
};

type Row = { id: string; runId: string; title: string; label: string; detail?: string };

function inboxRow(item: InboxItem): Row {
  return {
    id: `inbox-${item.id}`,
    runId: item.run.id,
    title: item.title,
    label: kindLabel[item.kind],
    detail: item.why,
  };
}

export default function InboxScreen() {
  const { state, controller: auth } = useMobileSession();
  const [controller] = useState(createMobileInboxController);
  const inbox = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const { colors, styles } = useMobileTheme();
  const router = useRouter();
  const [showWorkspaces, setShowWorkspaces] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [workspaceError, setWorkspaceError] = useState<string>();
  const session = state.status === "signed_in" ? state : null;
  const workspaceId = session?.activeWorkspace?.id ?? null;
  const client = session?.signingOut ? null : (session?.workspaceClient ?? null);

  useEffect(() => {
    void controller.setWorkspace(workspaceId, client);
  }, [controller, workspaceId, client]);

  useEffect(() => {
    if (AppState.currentState === "active") controller.startStream();
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") void controller.resumeStream();
      else controller.pauseStream();
    });
    return () => {
      subscription.remove();
      controller.pauseStream();
    };
  }, [controller]);

  if (!session) return null;
  const currentInbox = inbox.workspaceId === workspaceId ? inbox : null;
  const sections: { title: string; empty: string; data: Row[] }[] = [
    {
      title: "Needs your review",
      empty: "No decisions waiting for you.",
      data: currentInbox?.needsReview.map(inboxRow) ?? [],
    },
    {
      title: "Blocked",
      empty: "No blocked or returned runs.",
      data: currentInbox?.blocked.map(inboxRow) ?? [],
    },
    {
      title: "Active runs",
      empty: "No active runs.",
      data:
        currentInbox?.running.map((run) => ({
          id: `run-${run.id}`,
          runId: run.id,
          title: run.workItem.title,
          label: run.status.replaceAll("_", " "),
          ...(run.detail ? { detail: run.detail } : {}),
        })) ?? [],
    },
  ];
  const connection = currentInbox?.connection ?? "connecting";

  async function selectWorkspace(id: string) {
    setSelecting(true);
    setWorkspaceError(undefined);
    const result = await auth.selectWorkspace(id);
    setSelecting(false);
    if (result.ok) setShowWorkspaces(false);
    else setWorkspaceError(result.error.message);
  }

  return (
    <SafeAreaView style={styles.screen} edges={["top", "left", "right"]}>
      <SectionList
        sections={workspaceId ? sections : []}
        stickySectionHeadersEnabled={false}
        keyExtractor={(row) => row.id}
        contentContainerStyle={[styles.content, { gap: 0, paddingBottom: 28 }]}
        refreshControl={
          workspaceId ? (
            <RefreshControl
              refreshing={currentInbox?.refreshing ?? true}
              onRefresh={() => void controller.resumeStream()}
              tintColor={colors.accent}
              colors={[colors.accent]}
            />
          ) : undefined
        }
        ListHeaderComponent={
          <View style={{ gap: 12, marginBottom: 20 }}>
            <Text accessibilityRole="header" style={styles.title}>
              Decision Inbox
            </Text>
            {session.activeWorkspace ? (
              <View style={[styles.row, { flexWrap: "wrap" }]}>
                <Pressable
                  accessibilityLabel={`Switch workspace, current workspace ${session.activeWorkspace.name}`}
                  accessibilityRole="button"
                  style={[styles.button, styles.secondary, { maxWidth: "100%" }]}
                  disabled={session.signingOut}
                  onPress={() => {
                    setWorkspaceError(undefined);
                    setShowWorkspaces(true);
                  }}
                >
                  <Text numberOfLines={1} style={styles.secondaryLabel}>
                    {session.activeWorkspace.name} ▾
                  </Text>
                </Pressable>
                <Text
                  accessibilityLiveRegion="polite"
                  style={[
                    styles.muted,
                    {
                      backgroundColor:
                        connection === "live" ? colors.accentSurface : colors.surface,
                      color: connection === "live" ? colors.accent : colors.muted,
                      borderRadius: 24,
                      paddingHorizontal: 12,
                      paddingVertical: 6,
                      overflow: "hidden",
                    },
                  ]}
                >
                  {connectionLabel[connection]}
                </Text>
              </View>
            ) : (
              <Text style={styles.body}>Your account doesn’t belong to any workspaces yet.</Text>
            )}
            {currentInbox?.error && (
              <Text accessibilityRole="alert" style={styles.error}>
                {currentInbox.error}
              </Text>
            )}
          </View>
        }
        renderSectionHeader={({ section }) => (
          <View style={{ paddingBottom: 8, paddingTop: 12 }}>
            <Text accessibilityRole="header" style={styles.heading}>
              {section.title}
            </Text>
            {section.data.length === 0 && !currentInbox?.refreshing && !currentInbox?.error && (
              <Text style={styles.muted}>{section.empty}</Text>
            )}
          </View>
        )}
        renderItem={({ item, section }) => (
          <Pressable
            accessibilityRole="button"
            accessibilityHint="Opens run details"
            style={({ pressed }) => [
              styles.card,
              styles.row,
              { marginBottom: 8 },
              pressed && styles.pressed,
            ]}
            onPress={() =>
              router.push({ pathname: "/runs/[runId]", params: { runId: item.runId } })
            }
          >
            <View style={[styles.grow, { gap: 4 }]}>
              <Text
                style={[
                  styles.muted,
                  {
                    color: section.title === "Blocked" ? colors.warning : colors.accent,
                    textTransform: "capitalize",
                  },
                ]}
              >
                {item.label}
              </Text>
              <Text style={styles.label}>{item.title}</Text>
              {!!item.detail && (
                <Text style={styles.muted} numberOfLines={2}>
                  {item.detail}
                </Text>
              )}
            </View>
            <Text accessible={false} style={styles.heading}>
              ›
            </Text>
          </Pressable>
        )}
      />
      <Modal
        visible={showWorkspaces}
        transparent
        animationType="fade"
        onRequestClose={() => setShowWorkspaces(false)}
      >
        <SafeAreaView
          style={{ flex: 1, padding: 20, justifyContent: "center", backgroundColor: colors.scrim }}
        >
          <View accessibilityViewIsModal style={[styles.card, { maxHeight: "80%" }]}>
            <Text accessibilityRole="header" style={styles.heading}>
              Switch workspace
            </Text>
            <ScrollView contentContainerStyle={{ gap: 6 }}>
              {session.workspaces.map((workspace) => {
                const selected = workspace.id === workspaceId;
                return (
                  <Pressable
                    key={workspace.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected, disabled: selecting }}
                    disabled={selecting}
                    onPress={() => void selectWorkspace(workspace.id)}
                    style={[
                      styles.button,
                      styles.row,
                      selected && styles.secondary,
                      { justifyContent: "flex-start" },
                    ]}
                  >
                    <Text style={[styles.label, styles.grow]}>{workspace.name}</Text>
                    <Text
                      style={[
                        styles.muted,
                        {
                          color: colors.accent,
                          backgroundColor: selected ? colors.surface : colors.accentSurface,
                          borderRadius: 12,
                          paddingHorizontal: 8,
                          paddingVertical: 3,
                          overflow: "hidden",
                          textTransform: "capitalize",
                        },
                      ]}
                    >
                      {workspace.role}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
            {workspaceError && (
              <Text accessibilityRole="alert" style={styles.error}>
                {workspaceError}
              </Text>
            )}
            <Pressable
              accessibilityRole="button"
              style={[styles.button, styles.secondary]}
              onPress={() => setShowWorkspaces(false)}
            >
              <Text style={styles.secondaryLabel}>Done</Text>
            </Pressable>
          </View>
        </SafeAreaView>
      </Modal>
    </SafeAreaView>
  );
}
