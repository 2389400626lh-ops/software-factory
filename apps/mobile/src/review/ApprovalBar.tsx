import type { ClientError, Result } from "@agentrail/sdk";
import { useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import type { MobileApprovalState } from "../model/approval.ts";
import { createMobileStyles, useMobileStyles } from "../ui/theme.ts";
import type { ReviewDecision } from "./controller.ts";

interface ApprovalBarProps {
  approvalState?: MobileApprovalState | undefined;
  refusal?: ClientError | undefined;
  submitting: boolean;
  requiresApprovalComment: boolean;
  drafts: Partial<Record<ReviewDecision, string>>;
  setDraft: (decision: ReviewDecision, value: string) => void;
  reload: () => Promise<void>;
  submit: (decision: ReviewDecision, comment?: string) => Promise<Result<{ ok: true }>>;
  openWebUrl: (url: string) => Promise<unknown>;
}

const labels = { approve: "Approve", request_changes: "Request changes", reject: "Reject" };
const decisionFlags = {
  approve: "canApprove",
  request_changes: "canRequestChanges",
  reject: "canReject",
} as const;

function refusalText(refusal: ClientError) {
  switch (refusal.code) {
    case "separation_of_duties":
      return "Separation of duties prevents you from deciding this approval.";
    case "channel_not_allowed":
      return "The server requires a different approval channel. Continue in the web app.";
    case "already_decided":
      return "This approval already has your decision or is closed.";
    case "reason_required":
      return "A written reason is required. Enter or expand your comment and try again.";
    default:
      return refusal.message;
  }
}

export function ApprovalBar({
  approvalState,
  refusal,
  submitting,
  requiresApprovalComment,
  drafts,
  setDraft,
  reload,
  submit,
  openWebUrl,
}: ApprovalBarProps) {
  const { colors, styles } = useMobileStyles(reviewStyles);
  const [decision, setDecision] = useState<ReviewDecision>();
  const [browserError, setBrowserError] = useState(false);
  if (!approvalState) return null;

  if (approvalState.mode === "stale")
    return (
      <View style={[styles.bar, styles.stale]}>
        <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={styles.warning}>
          {refusal?.code === "event_stream_unavailable"
            ? "Live updates stopped. Reload the review."
            : "Artifact updated — reload diff"}
        </Text>
        <DecisionButton
          label="Reload review"
          onPress={() => {
            setDecision(undefined);
            void reload();
          }}
          disabled={submitting}
        />
      </View>
    );

  if (approvalState.mode === "web_only")
    return (
      <View style={styles.bar}>
        <Text accessibilityLiveRegion="polite" style={refusal ? styles.error : styles.body}>
          {refusal ? refusalText(refusal) : approvalState.reason}
        </Text>
        {approvalState.webHandoffUrl && (
          <DecisionButton
            label="Review & Approve in Web App"
            primary
            disabled={submitting}
            onPress={() => {
              const url = approvalState.webHandoffUrl;
              if (!url) return;
              setBrowserError(false);
              void openWebUrl(url).catch(() => setBrowserError(true));
            }}
          />
        )}
        {browserError && (
          <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={styles.error}>
            Could not open the web app. Try again.
          </Text>
        )}
      </View>
    );

  function openComment(next: ReviewDecision) {
    setDecision(next);
  }

  function closeComment() {
    if (decision) setDraft(decision, "");
    setDecision(undefined);
  }

  const decisionsAllowed =
    approvalState.canApprove || approvalState.canRequestChanges || approvalState.canReject;
  const comment = decision ? (drafts[decision] ?? "") : "";
  return (
    <View style={styles.bar}>
      {approvalState.mode === "require_diff" && (
        <Text style={styles.body}>Open diff to unlock Approve. Review each bound artifact.</Text>
      )}
      {approvalState.mode === "not_eligible" && !refusal && (
        <Text accessibilityLiveRegion="polite" style={styles.body}>
          {approvalState.reason}
        </Text>
      )}
      {refusal && (
        <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={styles.error}>
          {refusalText(refusal)}
        </Text>
      )}
      {decisionsAllowed && (
        <View style={styles.actions}>
          {(approvalState.canApprove || approvalState.mode === "require_diff") && (
            <DecisionButton
              label="Approve"
              primary
              disabled={!approvalState.canApprove || submitting}
              onPress={() => {
                if (requiresApprovalComment) openComment("approve");
                else void submit("approve");
              }}
            />
          )}
          {approvalState.canRequestChanges && (
            <DecisionButton
              label="Request changes"
              disabled={submitting}
              onPress={() => openComment("request_changes")}
            />
          )}
          {approvalState.canReject && (
            <DecisionButton
              label="Reject"
              disabled={submitting}
              onPress={() => openComment("reject")}
            />
          )}
        </View>
      )}
      {submitting && (
        <ActivityIndicator color={colors.accent} accessibilityLabel="Submitting decision" />
      )}
      {decision && approvalState[decisionFlags[decision]] && (
        <Modal
          animationType="fade"
          transparent
          onRequestClose={() => {
            if (!submitting) closeComment();
          }}
        >
          <KeyboardAvoidingView
            style={styles.overlay}
            behavior={Platform.OS === "ios" ? "padding" : undefined}
          >
            <View accessibilityViewIsModal style={styles.modal}>
              <Text accessibilityRole="header" style={styles.heading}>
                {labels[decision]}
              </Text>
              <Text style={styles.body}>Comment required</Text>
              <TextInput
                accessibilityLabel="Decision comment"
                placeholder="Explain your decision"
                placeholderTextColor={colors.muted}
                multiline
                autoFocus
                editable={!submitting}
                value={comment}
                onChangeText={(value) => setDraft(decision, value)}
                style={styles.input}
              />
              {refusal && (
                <Text
                  accessibilityRole="alert"
                  accessibilityLiveRegion="polite"
                  style={styles.error}
                >
                  {refusalText(refusal)}
                </Text>
              )}
              <View style={styles.actions}>
                <DecisionButton label="Cancel" disabled={submitting} onPress={closeComment} />
                <DecisionButton
                  label={submitting ? "Sending…" : labels[decision]}
                  primary
                  disabled={submitting || !comment.trim()}
                  onPress={() => {
                    void submit(decision, comment).then((result) => {
                      if (result.ok) closeComment();
                    });
                  }}
                />
              </View>
            </View>
          </KeyboardAvoidingView>
        </Modal>
      )}
    </View>
  );
}

function DecisionButton({
  label,
  onPress,
  disabled = false,
  primary = false,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  primary?: boolean;
}) {
  const { styles } = useMobileStyles(reviewStyles);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        primary && styles.primary,
        disabled && styles.disabled,
        pressed && styles.pressed,
      ]}
    >
      <Text style={primary ? styles.primaryText : styles.buttonText}>{label}</Text>
    </Pressable>
  );
}

const reviewStyles = createMobileStyles((colors) =>
  StyleSheet.create({
    bar: {
      backgroundColor: colors.surface,
      borderTopWidth: 1,
      borderColor: colors.border,
      padding: 12,
      gap: 8,
    },
    stale: { backgroundColor: colors.warningSurface, borderColor: colors.warning },
    body: { color: colors.muted, fontSize: 14, lineHeight: 19 },
    warning: { color: colors.warning, fontWeight: "700", fontSize: 15 },
    error: { color: colors.danger, fontSize: 14, lineHeight: 19 },
    actions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
    button: {
      minHeight: 44,
      justifyContent: "center",
      alignItems: "center",
      borderRadius: 8,
      backgroundColor: colors.accentSurface,
      paddingHorizontal: 14,
      paddingVertical: 10,
    },
    primary: { backgroundColor: colors.accent },
    primaryText: { color: colors.onAccent, fontWeight: "700", textAlign: "center" },
    buttonText: { color: colors.accent, fontWeight: "700", textAlign: "center" },
    disabled: { opacity: 0.62 },
    pressed: { opacity: 0.78 },
    overlay: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      padding: 20,
      backgroundColor: colors.scrim,
    },
    modal: {
      width: "100%",
      maxWidth: 480,
      gap: 12,
      padding: 18,
      borderRadius: 14,
      backgroundColor: colors.surface,
    },
    heading: { color: colors.text, fontSize: 20, fontWeight: "700" },
    input: {
      minHeight: 110,
      color: colors.text,
      backgroundColor: colors.background,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: 8,
      padding: 12,
      fontSize: 16,
      textAlignVertical: "top",
    },
  }),
);
