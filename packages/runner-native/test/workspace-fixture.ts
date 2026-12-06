import { nativeFiles } from "../src/archive.ts";
import type { WorkspaceTree } from "../src/paths.ts";

export function memoryTree() {
  const nodes = new Map<string, { kind: string; data?: Uint8Array }>([
    [".", { kind: "directory" }],
  ]);
  const tree: WorkspaceTree = {
    async list(path) {
      const prefix = path === "." ? "" : `${path}/`;
      return [...nodes.keys()]
        .filter(
          (key) =>
            key !== "." &&
            key.startsWith(prefix) &&
            key.length > prefix.length &&
            !key.slice(prefix.length).includes("/"),
        )
        .map((key) => ({
          name: key.slice(prefix.length),
          kind: nodes.get(key)?.kind ?? "special",
        }));
    },
    async mkdir(path) {
      nodes.set(path, { kind: "directory" });
    },
    async read(path, maxBytes) {
      const data = nodes.get(path)?.data;
      if (!data) throw new Error("file unavailable");
      return data.slice(0, maxBytes);
    },
    async write(path, data) {
      nodes.set(path, { kind: "file", data: data.slice() });
    },
  };
  return { nodes, tree, files: nativeFiles((operation) => operation(tree)) };
}
