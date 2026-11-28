/**
 * Rendering helpers for the Wave 4 tests (not a test file): a component inside the factory
 * provider and a memory router, rendered to HTML on the server, as a browser would first see it.
 */
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { createElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import type { FactoryClient } from "../src/data/client.ts";
import { FactoryProvider } from "../src/data/react.tsx";

const Provider = FactoryProvider as (p: {
  client: FactoryClient;
  children?: ReactNode;
}) => ReactNode;

/** `el` inside the provider and a router at `/`, rendered once its routes have loaded. */
export async function renderWithin(client: FactoryClient, el: () => ReactNode): Promise<string> {
  const root = createRootRoute({
    component: () => createElement(Provider, { client }, el()),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  return renderToString(createElement(RouterProvider, { router } as never));
}

/** The text of HTML, entities decoded, for `toContain` on sentences. */
export const textOf = (html: string): string =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ");
