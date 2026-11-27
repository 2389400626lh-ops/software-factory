import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AccessRefused } from "@/components/team/AccessRefused";
import { createFixtureClient } from "@/data/fixture-client";
import { FactoryProvider, NodeProvider } from "@/data/react";
import { fixtureMode, selectClient } from "@/data/select";
import type { EventSourceFactory } from "@/data/sse";
import { holdStillWhileHidden } from "@/lib/still";
import { applyTheme, initialTheme, PrefsProvider } from "@/theme/prefs";
import { router } from "./router.tsx";
import "./styles/tokens.css";
import "./styles/app.css";

// Set the theme before the first paint so nothing flashes
applyTheme(initialTheme());
// A page rendered while hidden draws no frames, so entrance motion would leave it half drawn
holdStillWhileHidden(document, window);

const root = document.getElementById("root");
if (!root) throw new Error("missing #root");
const mount = root;

// Same-origin API v0 when `factory up` (or the dev proxy) answers; the demo fixtures otherwise
selectClient({
  search: window.location.search,
  fetch: (input, init) => window.fetch(input, init),
  EventSource:
    typeof window.EventSource === "function"
      ? (window.EventSource as unknown as EventSourceFactory)
      : undefined,
}).then((selection) => {
  let tree: React.ReactNode;
  if (selection.source === "api") {
    tree = (
      <FactoryProvider client={selection.client} serverVersion={selection.version}>
        <NodeProvider>
          <RouterProvider router={router} />
        </NodeProvider>
      </FactoryProvider>
    );
  } else if (selection.source === "refused") {
    tree = (
      <AccessRefused
        access={selection.access}
        health={selection.health}
        fetchHealth={() =>
          window
            .fetch("/api/v0/health", { headers: { accept: "application/json" } })
            .then((r) => (r.ok ? r.json() : undefined))
        }
        reload={() => window.location.reload()}
      />
    );
  } else {
    const client = createFixtureClient({
      now: Date.now(),
      latency: 120,
      ...fixtureMode(window.location.search),
    });
    client.startLive();
    tree = (
      <FactoryProvider client={client} controls={client} demoReason={selection.reason}>
        <NodeProvider>
          <RouterProvider router={router} />
        </NodeProvider>
      </FactoryProvider>
    );
  }
  createRoot(mount).render(
    <StrictMode>
      <PrefsProvider>{tree}</PrefsProvider>
    </StrictMode>,
  );
});
