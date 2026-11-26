/**
 * Node ids bound to transport keys (ADR-0013, "Transport and identity"). A node id stays bound to
 * the first stable key seen under it. Another key under that id is refused until an admin forgets
 * the node, so a second machine can't take over a node's name by renaming itself.
 */
import { open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { NodeId } from "@agentrail/contracts";

export interface NodeKeys {
  /** Binds `node` to `key` if it is bound to none, and returns the key it is bound to now. */
  bind(node: NodeId, key: string): Promise<string>;
  /** Unbinds a node, so the next key seen under its id binds it (`nodes.manage`). */
  forget(node: NodeId): Promise<void>;
  list(): Promise<{ node: NodeId; key: string }[]>;
}

/** Bindings for one process's life. Tests, and nodes that keep no state. */
export function memoryNodeKeys(initial: Record<NodeId, string> = {}): NodeKeys {
  const bound = new Map<NodeId, string>(Object.entries(initial));
  return {
    async bind(node, key) {
      const held = bound.get(node);
      if (held !== undefined) return held;
      bound.set(node, key);
      return key;
    },
    async forget(node) {
      bound.delete(node);
    },
    list: async () => [...bound].map(([node, key]) => ({ node, key })),
  };
}

/**
 * Bindings in a JSON file (0600) in the state directory: `{ "<node>": "<key>" }`. A new binding
 * is on disk, through a temporary file and a rename, before `bind` answers, so a restart can't
 * forget which key a node id belongs to. A file that can't be read as bindings is an error, never
 * an empty table.
 */
export function fileNodeKeys(path: string): NodeKeys {
  let loaded: Promise<Map<NodeId, string>> | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  function serial<T>(work: (bound: Map<NodeId, string>) => Promise<T>): Promise<T> {
    const next = tail.then(async () => work(await load()));
    tail = next.catch(() => undefined);
    return next;
  }
  function load() {
    loaded ??= (async () => {
      let text: string;
      try {
        text = await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
        throw error;
      }
      const value: unknown = JSON.parse(text);
      if (
        typeof value !== "object" ||
        value === null ||
        Array.isArray(value) ||
        !Object.values(value).every((key) => typeof key === "string")
      )
        throw new Error(`${path} doesn't hold node key bindings`);
      return new Map(Object.entries(value as Record<string, string>));
    })();
    // A failed read is tried again by the next call, not remembered.
    loaded.catch(() => {
      loaded = undefined;
    });
    return loaded;
  }
  async function save(bound: Map<NodeId, string>) {
    const partial = join(dirname(path), `.node-keys-${process.pid}-${Date.now()}.partial`);
    try {
      const file = await open(partial, "wx", 0o600);
      try {
        await file.writeFile(`${JSON.stringify(Object.fromEntries(bound), null, 2)}\n`);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(partial, path);
    } catch (error) {
      await rm(partial, { force: true });
      throw error;
    }
  }
  return {
    bind: (node, key) =>
      serial(async (bound) => {
        const held = bound.get(node);
        if (held !== undefined) return held;
        const next = new Map(bound).set(node, key);
        await save(next);
        bound.set(node, key);
        return key;
      }),
    forget: (node) =>
      serial(async (bound) => {
        if (!bound.has(node)) return;
        const next = new Map(bound);
        next.delete(node);
        await save(next);
        bound.delete(node);
      }),
    list: () => serial(async (bound) => [...bound].map(([node, key]) => ({ node, key }))),
  };
}
