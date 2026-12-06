import { SandboxError } from "@agentrail/sandbox";

const device = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)$/i;
const forbidden = /[\\:<>"|?*\p{Cc}\p{Cs}]/u;

export function canonicalPath(path: string): string {
  if (
    typeof path !== "string" ||
    path
      .split("/")
      .some(
        (part) =>
          !part ||
          part === "." ||
          part === ".." ||
          forbidden.test(part) ||
          /[ .]$/.test(part) ||
          device.test((part.split(".")[0] ?? "").trimEnd()),
      )
  ) {
    throw new SandboxError("invalid", "Unsafe native workspace path");
  }
  return path.normalize("NFC");
}

export function pathKey(path: string): string {
  return path.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
}

export type WorkspaceEntry = { name: string; kind: string };

/**
 * Trusted filesystem primitives, used only in a driver-serialized transaction.
 * The root is pinned, with mutation by guest processes excluded for the whole
 * transaction. list classifies without following links, including every Windows
 * reparse point and multiply linked file. Only ordinary directories and regular
 * singly linked files may be reported as "directory" and "file".
 */
export interface WorkspaceTree {
  list(path: string): Promise<readonly WorkspaceEntry[]>;
  /** Create exclusively, including against filesystem aliases. */
  mkdir(path: string): Promise<void>;
  read(path: string, maxBytes?: number): Promise<Uint8Array>;
  /** createOnly requires an exclusive open, never an overwrite through a filesystem alias. */
  write(path: string, data: Uint8Array, createOnly: boolean): Promise<void>;
}

export type WithWorkspace = <T>(operation: (tree: WorkspaceTree) => Promise<T>) => Promise<T>;

export async function workspaceChildren(tree: WorkspaceTree, path: string) {
  const children = new Map<string, WorkspaceEntry>();
  for (const entry of await tree.list(path)) {
    canonicalPath(entry.name);
    const key = pathKey(entry.name);
    if (entry.name.includes("/") || children.has(key)) {
      throw new SandboxError("invalid", "Ambiguous native workspace directory");
    }
    children.set(key, entry);
  }
  return children;
}

async function resolveWorkspaceEntry(
  tree: WorkspaceTree,
  path: string,
  kind: "file" | "directory",
  createParents = false,
) {
  if (path === "." && kind === "directory") return { path: ".", exists: true };
  const parts = canonicalPath(path).split("/");
  let parent = ".";
  let exists = true;
  for (const [index, part] of parts.entries()) {
    const found = (await workspaceChildren(tree, parent)).get(pathKey(part));
    const expected = index === parts.length - 1 ? kind : "directory";
    if (found && (found.name.normalize("NFC") !== part || found.kind !== expected)) {
      throw new SandboxError("invalid", "Unsafe native workspace entry");
    }
    const name = found?.name ?? part;
    parent = parent === "." ? name : `${parent}/${name}`;
    exists = found !== undefined;
    if (found) continue;
    if (!createParents) throw new SandboxError("invalid", "Native workspace entry is missing");
    if (expected === "directory") await tree.mkdir(parent);
  }
  return { path: parent, exists };
}

export async function resolveWorkspacePath(
  tree: WorkspaceTree,
  path: string,
  kind: "file" | "directory",
): Promise<string> {
  return (await resolveWorkspaceEntry(tree, path, kind)).path;
}

export async function createWorkspaceDirectory(tree: WorkspaceTree, path: string) {
  await resolveWorkspaceEntry(tree, path, "directory", true);
}

export async function writeWorkspaceFile(tree: WorkspaceTree, path: string, data: Uint8Array) {
  const entry = await resolveWorkspaceEntry(tree, path, "file", true);
  await tree.write(entry.path, data, !entry.exists);
}
