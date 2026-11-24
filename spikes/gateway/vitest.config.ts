import { defineConfig } from "vitest/config";

// The spike's tests need the Docker stack from run.sh, so they are not part of
// the root `bun run check`. Run them with `./run.sh`.
export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ["test/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
