import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AccessRefused, RefusalGate } from "@/components/team/AccessRefused";
import { type FetchLike, stillCopying } from "@/data/http-client";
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

const fetchFn: FetchLike = (input, init) => window.fetch(input, init);
const askCopying = () => stillCopying(fetchFn);
const reload = () => window.location.reload();

// Same-origin API v0 when `factory up` (or the dev proxy) answers; the demo fixtures only when
// no factory answered, never in place of one that refused this browser
selectClient({
  search: window.location.search,
  fetch: fetchFn,
  EventSource:
    typeof window.EventSource === "function"
      ? (window.EventSource as unknown as EventSourceFactory)
      : undefined,
}).then(async (selection) => {
  let tree: React.ReactNode;
  if (selection.source === "api") {
    // A session lost while the app is open swaps the whole app for the refused page
    tree = (
      <RefusalGate
        source={selection.client}
        health={selection.health}
        stillCopying={askCopying}
        reload={reload}
      >
        <FactoryProvider client={selection.client} serverVersion={selection.version}>
          <NodeProvider>
            <RouterProvider router={router} />
          </NodeProvider>
        </FactoryProvider>
      </RefusalGate>
    );
  } else if (selection.source === "refused") {
    tree = (
      <AccessRefused
        access={selection.access}
        health={selection.health}
        stillCopying={askCopying}
        reload={reload}
      />
    );
  } else {
    const { createFixtureClient } = await import("./data/fixture-client.ts");
    const client = createFixtureClient({
      now: Date.now(),
      latency: 120,
      ...fixtureMode(window.location.search),
    });
    client.startLive();
    // The demo's controls, for scripted checks of the demo (scripts/browser-check.ts) only
    (window as { __sfDemo?: unknown }).__sfDemo = client;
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
