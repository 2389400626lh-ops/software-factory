import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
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

type Manifest = {
  name: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

function moduleSpecifier(node: Node) {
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

function workspaceDirectory(path: string): string {
  return path.split(sep).slice(0, 2).join(sep);
}

async function checkWorkspaceImports(root: string): Promise<string[]> {
  const workspaces = new Map<string, Manifest>();
  const files: string[] = [];
  for (const path of globSync("{packages,apps}/*/package.json", { cwd: root }).sort()) {
    const directory = dirname(path);
    workspaces.set(directory, JSON.parse(readFileSync(join(root, path), "utf8")) as Manifest);
    files.push(...globSync(join(directory, "src/**/*.{ts,tsx}"), { cwd: root }).sort());
  }
  if (files.length === 0) return [];

  // Ask the repository's TS compiler for syntax trees without resolving or typechecking imports.
  const temp = mkdtempSync(join(tmpdir(), "sf-workspace-imports-"));
  const api = new API();
  try {
    const config = join(temp, "tsconfig.json");
    writeFileSync(
      config,
      JSON.stringify({
        files: files.map((file) => join(root, file)),
        compilerOptions: { jsx: "preserve", noResolve: true, noLib: true, types: [] },
      }),
    );
    const snapshot = await api.updateSnapshot({ openProjects: [config] });
    try {
      const [project] = snapshot.getProjects();
      if (!project) throw new Error("TypeScript did not open the workspace import check project");
      const violations: string[] = [];
      for (const file of files) {
        const source = await project.program.getSourceFile(join(root, file));
        if (!source) throw new Error(`TypeScript did not load ${file}`);
        const owner = workspaceDirectory(file);
        const manifest = workspaces.get(owner);
        if (!manifest) throw new Error(`Missing workspace manifest for ${file}`);
        const declared = {
          ...manifest.dependencies,
          ...manifest.devDependencies,
          ...manifest.optionalDependencies,
          ...manifest.peerDependencies,
        };

        const visit = (node: Node): Node => {
          const specifier = moduleSpecifier(node);
          if (
            specifier &&
            (isStringLiteral(specifier) || isNoSubstitutionTemplateLiteral(specifier))
          ) {
            const spec = specifier.text;
            const line = source.getLineAndCharacterOfPosition(specifier.end - 1).line;
            const location = `${file}:${line + 1}`;
            if (/^\.\.?($|\/)/.test(spec)) {
              const target = relative(root, resolve(root, dirname(file), spec));
              const other = workspaces.get(workspaceDirectory(target));
              if (other && other !== manifest) {
                violations.push(
                  `${location}: ${spec} crosses into ${other.name}. Use a public package export.`,
                );
              }
            } else if (spec.startsWith("@agentrail/")) {
              const dependency = spec.split("/").slice(0, 2).join("/");
              if (dependency !== manifest.name && !Object.hasOwn(declared, dependency)) {
                violations.push(
                  `${location}: ${spec} is undeclared. Add ${dependency} to ${join(owner, "package.json")}.`,
                );
              }
            }
          }
          return visitEachChild(node, visit);
        };
        visit(source);
      }
      return violations;
    } finally {
      await snapshot.dispose();
    }
  } finally {
    await api.close();
    rmSync(temp, { recursive: true, force: true });
  }
}

const root = resolve(process.argv[2] ?? fileURLToPath(new URL("../../", import.meta.url)));
const violations = await checkWorkspaceImports(root);
if (violations.length > 0) {
  console.error(violations.join("\n"));
  process.exitCode = 1;
} else {
  console.log("workspace-imports: all imports respect package boundaries");
}
