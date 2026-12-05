import type { Result } from "@agentrail/sdk";
import { type PropsWithChildren, useEffect, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { DiffFile, DiffHunk, DiffPreview } from "./diff-parser.ts";

interface DiffViewerProps {
  artifactHash: string;
  artifactName: string;
  isDiff: boolean;
  loadDiff: (hash: string) => Promise<Result<DiffPreview>>;
  onDiffViewed: (artifactHash: string) => void;
}

export function DiffViewer({
  artifactHash,
  artifactName,
  isDiff,
  loadDiff,
  onDiffViewed,
}: DiffViewerProps) {
  const [expanded, setExpanded] = useState(false);
  const label = isDiff ? "Diff" : "Artifact";
  return (
    <View style={styles.card}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        style={styles.row}
      >
        <Text style={styles.heading}>
          {expanded ? label : `Open ${label.toLowerCase()}`} · {artifactName}
        </Text>
        <Text style={styles.muted}>{expanded ? "Hide" : "Show"}</Text>
      </Pressable>
      {expanded && (
        <Preview artifactHash={artifactHash} loadDiff={loadDiff} onDiffViewed={onDiffViewed} />
      )}
    </View>
  );
}

function Preview({
  artifactHash,
  loadDiff,
  onDiffViewed,
}: Omit<DiffViewerProps, "artifactName" | "isDiff">) {
  const [preview, setPreview] = useState<DiffPreview>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [wrap, setWrap] = useState(true);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry fetches the same hash again.
  useEffect(() => {
    let active = true;
    void loadDiff(artifactHash)
      .then((result) => {
        if (!active) return;
        if (result.ok) setPreview(result.value);
        else setError(result.error.message);
      })
      .catch(() => {
        if (active) setError("Could not load artifact preview.");
      });
    return () => {
      active = false;
    };
  }, [artifactHash, loadDiff, attempt]);

  useEffect(() => {
    if (preview && !preview.truncated) onDiffViewed(artifactHash);
  }, [preview, onDiffViewed, artifactHash]);

  if (error)
    return (
      <View style={styles.content}>
        <Text accessibilityRole="alert" style={styles.muted}>
          {error}
        </Text>
        <Pressable
          accessibilityRole="button"
          style={styles.row}
          onPress={() => {
            setError(undefined);
            setAttempt(attempt + 1);
          }}
        >
          <Text style={styles.action}>Retry preview</Text>
        </Pressable>
      </View>
    );
  if (!preview)
    return (
      <ActivityIndicator style={styles.loading} accessibilityLabel="Loading artifact preview" />
    );

  return (
    <View style={styles.content}>
      {preview.truncated && (
        <Text accessibilityRole="alert" style={styles.warning}>
          Preview truncated
        </Text>
      )}
      <Pressable
        accessibilityRole="switch"
        accessibilityState={{ checked: wrap }}
        onPress={() => setWrap(!wrap)}
        style={styles.control}
      >
        <Text style={styles.action}>Wrap lines · {wrap ? "On" : "Off"}</Text>
      </Pressable>
      {preview.files.length ? (
        preview.files.map((file, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: File entries in an immutable preview may repeat a path.
          <FileSection key={`${index}-${file.path}`} file={file} wrap={wrap} />
        ))
      ) : preview.text ? (
        <CodeBlock wrap={wrap}>
          <Text style={styles.code} selectable>
            {preview.text}
          </Text>
        </CodeBlock>
      ) : (
        <Text style={styles.muted}>This artifact is empty.</Text>
      )}
    </View>
  );
}

function FileSection({ file, wrap }: { file: DiffFile; wrap: boolean }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <View style={styles.file}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={`${file.path}, ${file.additions} additions, ${file.deletions} deletions`}
        style={styles.row}
        onPress={() => setExpanded(!expanded)}
      >
        <Text style={styles.path}>{file.path}</Text>
        <Text style={[styles.pill, styles.added]}>+{file.additions}</Text>
        <Text style={[styles.pill, styles.removed]}>−{file.deletions}</Text>
      </Pressable>
      {expanded && (
        <View>
          {file.meta && file.meta.length > 0 && (
            <View style={styles.hunk}>
              {file.meta.map((entry, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: Metadata lines are immutable.
                <Text key={`${index}-${entry}`} style={styles.muted}>
                  {entry}
                </Text>
              ))}
            </View>
          )}
          {file.hunks.length ? (
            file.hunks.map((hunk, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: Hunks are immutable and headers may repeat.
              <HunkSection key={`${index}-${hunk.header}`} hunk={hunk} wrap={wrap} />
            ))
          ) : !file.meta?.length ? (
            <Text style={[styles.muted, styles.notice]}>No line changes in this preview.</Text>
          ) : null}
        </View>
      )}
    </View>
  );
}

function HunkSection({ hunk, wrap }: { hunk: DiffHunk; wrap: boolean }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        style={styles.hunk}
        onPress={() => setExpanded(!expanded)}
      >
        <Text style={styles.code}>{hunk.header}</Text>
      </Pressable>
      {expanded && (
        <CodeBlock wrap={wrap}>
          <Text style={styles.code} selectable>
            {hunk.lines.map((line, index) => (
              <Text
                // biome-ignore lint/suspicious/noArrayIndexKey: The immutable hunk can contain identical lines.
                key={index}
                style={
                  line.startsWith("+")
                    ? styles.added
                    : line.startsWith("-")
                      ? styles.removed
                      : undefined
                }
              >
                {line}
                {index < hunk.lines.length - 1 ? "\n" : ""}
              </Text>
            ))}
          </Text>
        </CodeBlock>
      )}
    </View>
  );
}

function CodeBlock({ wrap, children }: PropsWithChildren<{ wrap: boolean }>) {
  return wrap ? (
    <View style={styles.codeBlock}>{children}</View>
  ) : (
    <ScrollView horizontal nestedScrollEnabled contentContainerStyle={styles.codeBlock}>
      {children}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: "#FFFFFF", borderColor: "#D6E0EB", borderWidth: 1, borderRadius: 12 },
  row: {
    minHeight: 48,
    paddingHorizontal: 12,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  heading: { color: "#10223C", fontWeight: "700", fontSize: 16, flex: 1 },
  content: { paddingHorizontal: 12, paddingBottom: 12, gap: 8 },
  control: {
    minHeight: 44,
    justifyContent: "center",
    alignSelf: "flex-start",
    paddingHorizontal: 8,
  },
  action: { color: "#1549A6", fontWeight: "700" },
  warning: {
    color: "#784901",
    backgroundColor: "#FFF3D6",
    padding: 8,
    borderRadius: 6,
    alignSelf: "flex-start",
  },
  muted: { color: "#44566E", fontSize: 14 },
  loading: { padding: 16 },
  file: { borderWidth: 1, borderRadius: 8, borderColor: "#D6E0EB" },
  path: { flex: 1, color: "#10223C", fontSize: 14, fontWeight: "600" },
  pill: { borderRadius: 6, paddingHorizontal: 6, paddingVertical: 3, fontWeight: "700" },
  hunk: {
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: 10,
    paddingVertical: 8,
    backgroundColor: "#EAF1FB",
  },
  codeBlock: { backgroundColor: "#F4F7FB", padding: 8 },
  code: { fontFamily: "monospace", fontSize: 13, lineHeight: 20, color: "#1E3353" },
  added: { backgroundColor: "#DDF5E7", color: "#14532D" },
  removed: { backgroundColor: "#FDE7E7", color: "#8B2222" },
  notice: { padding: 10 },
});
