import type { ElectrobunConfig } from "electrobun";

export default {
  app: {
    name: "sf-spike-electrobun",
    identifier: "co.agentrail.spike.electrobun",
    version: "0.0.1",
    urlSchemes: ["agentrail-spike-electrobun"],
  },
  runtime: { exitOnLastWindowClosed: false },
  build: {
    mainProcess: "bun",
    bun: { entrypoint: "src/bun/index.ts" },
    mac: { bundleCEF: false },
  },
  release: { updateAuthority: "none" },
} satisfies ElectrobunConfig;
