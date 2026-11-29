// Reducers update one id at a time. Keep immutable updates as a path in a radix tree
// over the original record. Reading a public LedgerState table materializes its ordinary
// JSON record, including insertion order. A long fold need never enumerate historical runs.
import type { LedgerState } from "./state.ts";
import { own } from "./state.ts";

type Path<T> = {
  children?: Record<string, Path<T>>;
  entry?: { key: string; value: T; order: number };
};

function leaf<T>(root: Path<T>, key: string) {
  let node: Path<T> | undefined = root;
  for (const char of key) node = node?.children?.[char];
  return node?.entry;
}

function replace<T>(root: Path<T>, key: string, value: T, order: number): Path<T> {
  const parents: [Path<T>, string][] = [];
  let node = root;
  for (const char of key) {
    parents.push([node, char]);
    node = node.children?.[char] ?? {};
  }
  node = { ...node, entry: { key, value, order: node.entry?.order ?? order } };
  for (const [parent, char] of parents.reverse()) {
    node = { ...parent, children: { ...parent.children, [char]: node } };
  }
  return node;
}

type Table<T> = {
  base: Record<string, T>;
  root: Path<T>;
  writes: number;
  record?: Record<string, T>;
};
// The getter is shared by snapshots that share this table. A deserialized row simply
// starts a new tree over its ordinary record.
const backing = Symbol("ledger table");
type TableReader<T> = (() => Record<string, T>) & { [backing]?: Table<T> };
function tableOf<K extends keyof LedgerState>(state: LedgerState, name: K) {
  const read = Object.getOwnPropertyDescriptor(state, name)?.get as
    | TableReader<LedgerState[K][string]>
    | undefined;
  return read?.[backing];
}

export function lookup<K extends keyof LedgerState>(
  state: LedgerState,
  name: K,
  key: string,
): LedgerState[K][string] | undefined {
  const table: Table<LedgerState[K][string]> | undefined = tableOf(state, name);
  if (table?.record) return own(table.record, key);
  return table
    ? (leaf(table.root, key)?.value ?? own(table.base, key))
    : own(state[name] as Record<string, LedgerState[K][string]>, key);
}

function materialize<T>(table: Table<T>): Record<string, T> {
  if (table.record) return table.record;
  const entries = [];
  const todo = [table.root];
  for (const node of todo) {
    if (node.entry) entries.push(node.entry);
    if (node.children) todo.push(...Object.values(node.children));
  }
  entries.sort((a, b) => a.order - b.order);
  table.record = { ...table.base, ...Object.fromEntries(entries.map((e) => [e.key, e.value])) };
  return table.record;
}

export function writeFact<K extends keyof LedgerState>(
  state: LedgerState,
  name: K,
  key: string,
  value: LedgerState[K][string],
  owned: boolean,
): LedgerState {
  if (owned) {
    Object.defineProperty(state[name], key, {
      value,
      configurable: true,
      enumerable: true,
      writable: true,
    });
    return state;
  }
  const prev = tableOf(state, name);
  const base =
    prev?.record ?? prev?.base ?? (state[name] as Record<string, LedgerState[K][string]>);
  const root = replace(prev && !prev.record ? prev.root : {}, key, value, prev?.writes ?? 0);
  const next = { base, root, writes: (prev?.writes ?? 0) + 1 };
  const read: TableReader<LedgerState[K][string]> = () => materialize(next);
  read[backing] = next;
  const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(state);
  descriptors[name] = {
    get: read,
    configurable: true,
    enumerable: true,
    set(this: LedgerState, record: LedgerState[K]) {
      Object.defineProperty(this, name, {
        value: record,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    },
  };
  return Object.defineProperties({}, descriptors) as LedgerState;
}
