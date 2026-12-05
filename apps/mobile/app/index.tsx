import { StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

export default function HomeScreen() {
  return (
    <SafeAreaView style={styles.screen} edges={["bottom", "left", "right"]}>
      <View style={styles.content}>
        <Text accessibilityRole="header" style={styles.heading}>
          Mobile review
        </Text>
        <Text style={styles.body}>Sign-in and run review are coming in a later build.</Text>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#F8FAFC" },
  content: { padding: 24, gap: 8 },
  heading: { color: "#0F172A", fontSize: 24, fontWeight: "600" },
  body: { color: "#334155", fontSize: 16 },
});
