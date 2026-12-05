import { StyleSheet, useColorScheme } from "react-native";

const light = {
  background: "#F2F5F8",
  surface: "#FFFFFF",
  text: "#172337",
  muted: "#4B5C71",
  border: "#D4DDE6",
  accent: "#075B66",
  accentSurface: "#DBF1F1",
  onAccent: "#FFFFFF",
  success: "#14532D",
  successSurface: "#DDF5E7",
  warning: "#814800",
  warningSurface: "#FFF0D8",
  danger: "#A32836",
  dangerSurface: "#FBE8EA",
  scrim: "#12213680",
};

const dark: typeof light = {
  background: "#101820",
  surface: "#182431",
  text: "#F0F5FA",
  muted: "#A6B7C8",
  border: "#364657",
  accent: "#83DDDB",
  accentSurface: "#193C42",
  onAccent: "#0D272B",
  success: "#ADF0C8",
  successSurface: "#1B3D31",
  warning: "#FFD18B",
  warningSurface: "#47341C",
  danger: "#FFACB3",
  dangerSurface: "#492730",
  scrim: "#070B11B3",
};

export const typography = {
  title: { fontSize: 32, fontWeight: "700", letterSpacing: -0.8 },
  heading: { fontSize: 20, fontWeight: "700" },
  label: { fontSize: 15, fontWeight: "600" },
  body: { fontSize: 16, lineHeight: 23 },
  small: { fontSize: 13, lineHeight: 19 },
} as const;

function theme(colors: typeof light) {
  const styles = StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.background },
    content: { padding: 20, gap: 20, width: "100%", maxWidth: 640, alignSelf: "center" },
    title: { ...typography.title, color: colors.text },
    heading: { ...typography.heading, color: colors.text },
    label: { ...typography.label, color: colors.text },
    body: { ...typography.body, color: colors.text },
    muted: { ...typography.small, color: colors.muted },
    error: { ...typography.small, color: colors.danger },
    card: {
      backgroundColor: colors.surface,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: 16,
      padding: 16,
      gap: 10,
    },
    button: {
      minHeight: 48,
      paddingHorizontal: 14,
      paddingVertical: 10,
      borderRadius: 12,
      alignItems: "center",
      justifyContent: "center",
    },
    buttonLabel: { ...typography.label, color: colors.onAccent, textAlign: "center" },
    primary: { backgroundColor: colors.accent },
    secondary: { backgroundColor: colors.accentSurface },
    secondaryLabel: { ...typography.label, color: colors.accent, textAlign: "center" },
    destructive: { backgroundColor: colors.dangerSurface },
    destructiveLabel: { ...typography.label, color: colors.danger, textAlign: "center" },
    input: {
      ...typography.body,
      color: colors.text,
      minHeight: 48,
      backgroundColor: colors.background,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 10,
      paddingHorizontal: 12,
      paddingVertical: 10,
    },
    row: { flexDirection: "row", alignItems: "center", gap: 10 },
    grow: { flex: 1 },
    disabled: { opacity: 0.48 },
    pressed: { opacity: 0.75 },
  });
  return { colors, styles };
}

const lightTheme = theme(light);
const darkTheme = theme(dark);

export function useMobileTheme() {
  return useColorScheme() === "dark" ? darkTheme : lightTheme;
}

export function createMobileStyles<T>(create: (colors: typeof light) => T) {
  return { light: create(light), dark: create(dark) };
}

export function useMobileStyles<T>(variants: { light: T; dark: T }) {
  const { colors } = useMobileTheme();
  return { styles: colors === dark ? variants.dark : variants.light, colors };
}
