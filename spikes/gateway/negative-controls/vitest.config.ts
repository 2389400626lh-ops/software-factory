import { defineConfig } from "vitest/config";

// The negative-control tests need the default stack plus this directory's
// overlay. ../run.sh starts both; run them with `./run.sh`.
export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ["*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
