import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createFixtureClient } from "@/data/fixture-client";
import { FactoryProvider } from "@/data/react";
import { selectClient } from "@/data/select";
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
        <RouterProvider router={router} />
      </FactoryProvider>
    );
  } else {
    const client = createFixtureClient({ now: Date.now(), latency: 120 });
    client.startLive();
    tree = (
      <FactoryProvider client={client} controls={client} demoReason={selection.reason}>
        <RouterProvider router={router} />
      </FactoryProvider>
    );
  }
  createRoot(mount).render(
    <StrictMode>
      <PrefsProvider>{tree}</PrefsProvider>
    </StrictMode>,
  );
});
