import { globSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Node, SyntaxKind } from "typescript/unstable/ast";
import {
  isCallExpression,
  isExportDeclaration,
  isExternalModuleReference,
  isIdentifier,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isNoSubstitutionTemplateLiteral,
  isStringLiteral,
} from "typescript/unstable/ast/is";
import { visitEachChild } from "typescript/unstable/ast/visitor";
import { API } from "typescript/unstable/async";
import { expect, it } from "vitest";

function specifier(node: Node) {
  if (isImportDeclaration(node) || isExportDeclaration(node)) return node.moduleSpecifier;
  if (isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference))
    return node.moduleReference.expression;
  if (isImportTypeNode(node) && isLiteralTypeNode(node.argument)) return node.argument.literal;
  if (
    isCallExpression(node) &&
    (node.expression.kind === SyntaxKind.ImportKeyword ||
      (isIdentifier(node.expression) && node.expression.text === "require"))
  )
    return node.arguments[0];
}
it("keeps enterprise transport, cluster and orchestration imports outside the solo graph", async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const pending = new Set(
    globSync("packages/{cli,core}/src/**/*.{ts,tsx}", { cwd: root }).map((file) =>
      resolve(root, file),
    ),
  );
  expect(pending.size).toBeGreaterThan(0);
  const forbidden =
    /^(?:nats(?:\/|$)|@(?:nats-io|temporalio)\/|@kubernetes\/client-node(?:\/|$)|@agentrail\/(?:transport-nats|sandbox-kubernetes|orchestrator-temporal)(?:\/|$))/;
  const api = new API();
  try {
    const snapshot = await api.updateSnapshot({ openProjects: [resolve(root, "tsconfig.json")] });
    const project = snapshot.getProjects()[0]!;
    const violations: string[] = [];
    for (const file of pending) {
      const source = await project.program.getSourceFile(file);
      if (!source) throw Error("Missing source: " + file);
      const resolver = createRequire(file);
      function visit(node: Node): Node {
        const value = specifier(node);
        if (value && (isStringLiteral(value) || isNoSubstitutionTemplateLiteral(value))) {
          const spec = value.text;
          if (forbidden.test(spec)) violations.push(file + " imports " + spec);
          else if (spec.startsWith(".") || spec.startsWith("@agentrail/")) {
            const target = realpathSync(
              spec.startsWith(".") ? resolve(dirname(file), spec) : resolver.resolve(spec),
            );
            if (/\.[cm]?[jt]sx?$/.test(target)) pending.add(target);
          }
        }
        return visitEachChild(node, visit);
      }
      visit(source);
    }
    expect(violations).toEqual([]);
    await snapshot.dispose();
  } finally {
    await api.close();
  }
}, 60000);
