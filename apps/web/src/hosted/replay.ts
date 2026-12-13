import type { PostHogConfig } from "posthog-js/dist/module.no-external";
import type { HostedSessionResponse } from "./client.ts";

type Replay = NonNullable<HostedSessionResponse["replay"]>;

const sections = new Set([
  "runs",
  "connections",
  "org",
  "config",
  "benchmarks",
  "operator",
  "work-items",
  "workflows",
  "review",
  "insights",
  "runners",
  "setup",
  "team",
  "nodes",
  "notifications",
  "context",
  "policy",
  "budgets",
  "findings",
]);
const pageProperties = new Set([
  "distinct_id",
  "token",
  "$current_url",
  "$pathname",
  "$session_id",
  "$window_id",
  "$device_id",
  "$process_person_profile",
  "$lib",
  "$lib_version",
  "$browser",
  "$device_type",
  "$os",
  "$screen_height",
  "$screen_width",
  "$viewport_height",
  "$viewport_width",
]);

// Preserve the screen name without run IDs, query strings, or fragments.
export function replayUrl(value: string) {
  const url = new URL(value);
  const section = url.pathname.split("/")[1];
  return `${url.origin}/${sections.has(section) ? section : ""}`;
}

export function replayConfig(host: string) {
  return {
    api_host: host,
    disable_external_dependency_loading: true,
    persistence: "memory",
    person_profiles: "never",
    respect_dnt: true,
    autocapture: false,
    capture_pageview: "history_change",
    capture_pageleave: false,
    capture_dead_clicks: false,
    capture_exceptions: false,
    capture_performance: false,
    save_referrer: false,
    save_campaign_params: false,
    disable_surveys: true,
    advanced_disable_feature_flags: true,
    enable_recording_console_log: false,
    disable_session_recording: false,
    session_recording: {
      maskAllInputs: true,
      maskTextSelector: "*",
      blockSelector: "iframe, canvas, .sf-hosted-runner-setup",
      maskAttributeFn: (name, value, element?: Element) => {
        // rrweb stores inlined stylesheets in a synthetic attribute.
        if (name === "_cssText" && element?.tagName === "LINK") return value;
        if (name === "style" && !/url\(/i.test(value)) return value;
        return /^(class|type|role|width|height|viewBox|d|fill|stroke|data-variant|data-size|data-state|data-theme)$/.test(
          name,
        )
          ? value
          : "";
      },
      recordHeaders: false,
      recordBody: false,
      captureJsonLd: false,
      maskCapturedNetworkRequestFn: (request) =>
        request.name && !request.method ? { ...request, name: replayUrl(request.name) } : null,
    },
    before_send(event) {
      if (event.event === "$snapshot") return event;
      if (event.event !== "$pageview") return null;
      const url = replayUrl(event.properties.$current_url);
      event.properties.$current_url = url;
      event.properties.$pathname = new URL(url).pathname;
      for (const key of Object.keys(event.properties)) {
        if (!pageProperties.has(key)) delete event.properties[key];
      }
      delete event.$set;
      delete event.$set_once;
      return event;
    },
  } satisfies Partial<PostHogConfig>;
}

export async function startReplay({ token, host }: Replay) {
  const [{ default: posthog }] = await Promise.all([
    import("posthog-js/dist/module.no-external"),
    import("posthog-js/dist/posthog-recorder"),
  ]);
  posthog.init(token, replayConfig(host));
}
