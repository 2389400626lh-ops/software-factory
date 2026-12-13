import { expect, it } from "vitest";
import { replayConfig, replayUrl } from "../src/hosted/replay.ts";

const config = replayConfig("https://us.i.posthog.com");

it("keeps only the screen name in replay URLs and pageviews", () => {
  const url = "https://factory.example/runs/r_private?code=private#private";
  expect(replayUrl(url)).toBe("https://factory.example/runs");
  expect(replayUrl("https://factory.example/private")).toBe("https://factory.example/");
  const page = config.before_send({
    uuid: "test",
    event: "$pageview",
    properties: {
      $current_url: url,
      $session_id: "test-session",
      $session_entry_url: url,
      $prev_pageview_pathname: "/private",
      $title: "private",
    },
    $set_once: { $initial_current_url: url },
  });
  expect(page?.properties).toEqual({
    $current_url: "https://factory.example/runs",
    $pathname: "/runs",
    $session_id: "test-session",
  });
  expect(page?.$set_once).toBeUndefined();
  expect(config.before_send({ uuid: "test", event: "$autocapture", properties: {} })).toBeNull();
});

it("masks credentials and text while preserving layout and recording data", () => {
  const recording = config.session_recording;
  expect(recording.maskAllInputs).toBe(true);
  expect(recording.maskTextSelector).toBe("*");
  expect(config.enable_recording_console_log).toBe(false);
  expect(config.capture_performance).toBe(false);
  expect(recording.maskAttributeFn("class", "sf-card")).toBe("sf-card");
  for (const name of ["href", "title", "aria-label", "value", "src"])
    expect(recording.maskAttributeFn(name, "private")).toBe("");
  const snapshot = { uuid: "test", event: "$snapshot", properties: { $snapshot_data: [] } };
  expect(config.before_send(snapshot)).toBe(snapshot);
});
