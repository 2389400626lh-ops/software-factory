import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ControlConsole } from "../src/screens/run/ControlConsole.tsx";
import { ReviewPreviewCard, reviewOrigin } from "../src/screens/run/ReviewPreviewCard.tsx";

it("renders the holder, available controls and immutable review SHA", () => {
  const console = renderToStaticMarkup(
    createElement(ControlConsole, {
      runId: "r",
      actor: "max",
      leaseId: "l",
      initial: { state: "held", holder: { id: "max" }, expiresAt: 1, leaseId: "l", controlId: "c" },
    }),
  );
  expect(console).toContain("max");
  expect(console).toContain("Run command");
  expect(console).toContain("Resume");
  expect(console).toContain("Submit");
  const preview = renderToStaticMarkup(
    createElement(ReviewPreviewCard, {
      runId: "r",
      actor: "max",
      steerer: false,
      target: { headSha: "abcd1234".repeat(5), artifactHash: "test" },
    }),
  );
  expect(preview).toContain("abcd1234");
  expect(preview).toContain("Request preview");
  expect(reviewOrigin("https://preview.test:7400")).toBe("https://preview.test:7400");
  for (const url of [
    "javascript:alert(1)",
    "https://test:secret@preview.test",
    "https://preview.test/?token=test",
  ])
    expect(reviewOrigin(url)).toBeUndefined();
});
