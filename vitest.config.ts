import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "packages/*/test/**/*.test.ts",
      "packages/*/src/**/*.test.ts",
      "apps/*/test/**/*.test.ts",
      "spikes/*/test/**/*.test.ts",
      "scripts/ci/*.test.ts",
    ],
    // Spikes whose tests need their own Docker stack run from their run.sh, not here.
    exclude: ["**/node_modules/**", "spikes/gateway/**"],
    passWithNoTests: false,
  },
});
