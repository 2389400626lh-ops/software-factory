import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * `bun run --cwd apps/web dev` proxies /api to a running `factory up` on 127.0.0.1, so the dev
 * server shows real data. Set FACTORY_PORT to the port `factory up` printed (default 7347), or
 * FACTORY_API to a full origin. With nothing listening, the app falls back to demo data.
 */
const DEV_PORT = 5173;
const apiTarget =
  process.env.FACTORY_API ?? `http://127.0.0.1:${process.env.FACTORY_PORT ?? "7347"}`;
const devOrigins = new Set([`http://127.0.0.1:${DEV_PORT}`, `http://localhost:${DEV_PORT}`]);

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  build: {
    license: { fileName: "THIRD_PARTY_WEB.md" },
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              // Keep the shared runtime cacheable across app releases. Leave route dependencies
              // to automatic splitting so a vendor group cannot make secondary screens eager.
              name: "react-router",
              test: /\/node_modules\/(?:react|react-dom|scheduler|@tanstack\/(?:react-router|react-store|router-core|store))\//,
            },
          ],
        },
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: DEV_PORT,
    strictPort: true,
    proxy: {
      "/api": {
        target: apiTarget,
        // The server checks Host (DNS rebinding) and, on writes, Origin (CSRF) against its own
        // origin. Rewrite both, but Origin only when the request came from this dev server's own
        // page, so a third-party page posting through the proxy is still refused.
        changeOrigin: true,
        configure(proxy) {
          proxy.on("proxyReq", (req, incoming) => {
            const origin = incoming.headers.origin;
            if (typeof origin === "string" && devOrigins.has(origin))
              req.setHeader("origin", new URL(apiTarget).origin);
          });
        },
      },
    },
  },
});
