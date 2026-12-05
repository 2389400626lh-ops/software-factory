import type { GateRow } from "@agentrail/contracts";
import type { Result } from "@agentrail/sdk";
import { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import type { TextPreview } from "./diff-parser.ts";

type LoadLog = (hash: string) => Promise<Result<TextPreview>>;

export function GateEvidenceList({
  gates,
  loadLog,
}: {
  gates: readonly GateRow[];
  loadLog: LoadLog;
}) {
  return gates.length ? (
    <View style={styles.list}>
      {gates.map((gate) => (
        <GateCard key={`${gate.name}:${gate.artifactHash}`} gate={gate} loadLog={loadLog} />
      ))}
    </View>
  ) : (
    <Text style={styles.body}>No verification results for this revision yet.</Text>
  );
}

function gateStatus(gate: GateRow) {
  if (gate.result === "pass") return { label: "Pass", tone: styles.pass };
  if (gate.result === "waived") return { label: "Waived", tone: styles.warn };
  if (gate.result === "inconclusive") return { label: "Inconclusive", tone: styles.warn };
  if (gate.result === "error") return { label: "Error", tone: styles.fail };
  if (gate.result === "fail")
    return gate.enforcement === "advisory" || gate.enforcement === "shadow"
      ? { label: "Warning", tone: styles.warn }
      : { label: "Fail", tone: styles.fail };
  return { label: gate.state === "running" ? "Running" : "Pending", tone: styles.pending };
}

function GateCard({ gate, loadLog }: { gate: GateRow; loadLog: LoadLog }) {
  const [expanded, setExpanded] = useState(false);
  const logs = new Map(
    gate.evidence?.filter(({ kind }) => kind === "log").map((log) => [log.hash, log]),
  );
  const status = gateStatus(gate);
  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <Text style={styles.title}>{gate.name}</Text>
        <Text style={[styles.badge, status.tone]}>{status.label}</Text>
      </View>
      {gate.summary && <Text style={styles.body}>{gate.summary}</Text>}
      {logs.size > 0 && (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded(!expanded)}
          style={styles.control}
        >
          <Text style={styles.action}>{expanded ? "Hide logs" : "Show logs"}</Text>
        </Pressable>
      )}
      {expanded &&
        [...logs.values()].map(({ hash, label }) => (
          <LogPreview key={hash} hash={hash} label={label} loadLog={loadLog} />
        ))}
    </View>
  );
}

function LogPreview({
  hash,
  label,
  loadLog,
}: {
  hash: string;
  label?: string | undefined;
  loadLog: LoadLog;
}) {
  const [result, setResult] = useState<Result<TextPreview>>();
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry fetches the same hash again.
  useEffect(() => {
    let active = true;
    void loadLog(hash)
      .then((value) => {
        if (active) setResult(value);
      })
      .catch(() => {
        if (active) setResult({ ok: false, error: { message: "Could not load gate log." } });
      });
    return () => {
      active = false;
    };
  }, [hash, loadLog, attempt]);

  if (!result) return <ActivityIndicator accessibilityLabel="Loading log preview" />;
  if (!result.ok)
    return (
      <View>
        <Text accessibilityRole="alert" style={styles.body}>
          {result.error.message}
        </Text>
        <Pressable
          accessibilityRole="button"
          style={styles.control}
          onPress={() => {
            setResult(undefined);
            setAttempt(attempt + 1);
          }}
        >
          <Text style={styles.action}>Retry log</Text>
        </Pressable>
      </View>
    );

  return (
    <View style={styles.log}>
      {label && <Text style={styles.title}>{label}</Text>}
      {result.value.truncated && <Text style={[styles.badge, styles.warn]}>Log truncated</Text>}
      <Text style={styles.code} selectable>
        {result.value.text || "Empty log"}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  list: { gap: 8 },
  card: {
    gap: 6,
    padding: 12,
    borderWidth: 1,
    borderColor: "#D6E0EB",
    borderRadius: 12,
    backgroundColor: "#FFFFFF",
  },
  header: {
    flexDirection: "row",
    gap: 8,
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
  },
  title: { color: "#10223C", fontWeight: "700", fontSize: 15 },
  badge: {
    alignSelf: "flex-start",
    overflow: "hidden",
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    fontWeight: "700",
  },
  pass: { backgroundColor: "#DDF5E7", color: "#14532D" },
  fail: { backgroundColor: "#FDE7E7", color: "#8B2222" },
  warn: { backgroundColor: "#FFF3D6", color: "#784901" },
  pending: { backgroundColor: "#EAF1FB", color: "#1E3353" },
  control: { minHeight: 44, alignSelf: "flex-start", justifyContent: "center", paddingRight: 12 },
  body: { color: "#44566E", fontSize: 14, lineHeight: 20 },
  action: { color: "#1549A6", fontWeight: "700" },
  log: { gap: 6, backgroundColor: "#F4F7FB", borderRadius: 6, padding: 8 },
  code: { fontFamily: "monospace", color: "#1E3353", fontSize: 13, lineHeight: 19 },
});
