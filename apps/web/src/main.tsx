import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createFixtureClient } from "@/data/fixture-client";
import { FactoryProvider } from "@/data/react";
import { applyTheme, initialTheme, PrefsProvider } from "@/theme/prefs";
import { router } from "./router.tsx";
import "./styles/tokens.css";
import "./styles/app.css";

// Set the theme before the first paint so nothing flashes
applyTheme(initialTheme());

// Phase 1 replaces this with an HTTP + SSE client behind the same FactoryClient interface
const client = createFixtureClient({ now: Date.now(), latency: 120 });
client.startLive();

const root = document.getElementById("root");
if (!root) throw new Error("missing #root");
createRoot(root).render(
  <StrictMode>
    <PrefsProvider>
      <FactoryProvider client={client} controls={client}>
        <RouterProvider router={router} />
      </FactoryProvider>
    </PrefsProvider>
  </StrictMode>,
);
