import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { OrgAuditScreen } from "../src/screens/OrgAuditScreen.tsx";

it("renders the visible hierarchy, connection and verification result", () => {
  const props = {
    orgId: "Engineering",
    teams: [{ id: "Build", projects: ["Compiler"] }],
    connection: { name: "Workspace", linked: false },
    canExport: true,
    verification: { ok: true as const, count: 3, writer: "replica", seq: 1 },
  };
  const html = renderToStaticMarkup(createElement(OrgAuditScreen, props));
  for (const label of [
    "Engineering",
    "Build",
    "Compiler",
    "Workspace",
    "Link account",
    "/api/v0/audit/export",
    "Verified 3 commits through replica #1",
  ])
    expect(html).toContain(label);
  expect(
    renderToStaticMarkup(
      createElement(OrgAuditScreen, {
        ...props,
        canExport: false,
        connection: { name: "Workspace", linked: true },
      }),
    ),
  ).not.toContain("Link account");
});
