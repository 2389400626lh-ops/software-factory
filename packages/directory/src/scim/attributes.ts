import { memberFilter } from "./filter.ts";
import {
  type Attributes,
  boolean,
  type Collection,
  core,
  type Email,
  invalid,
  message,
  object,
  string,
} from "./model.ts";

const enterprise = "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User";
const names = [
  "formatted",
  "familyName",
  "givenName",
  "middleName",
  "honorificPrefix",
  "honorificSuffix",
];
const emailFields = ["value", "display", "primary", "type"];
function field(key: string, allowed: string[]) {
  return (
    allowed.find((k) => k.toLowerCase() === key.toLowerCase()) ??
    invalid("Unsupported attribute", "invalidPath")
  );
}
function fields(raw: unknown, allowed: string[]) {
  return Object.entries(object(raw)).map(([k, v]) => [field(k, allowed), v] as const);
}
function parseEmail(raw: unknown): Email {
  const record = Object.fromEntries(
    fields(raw, emailFields).map(([k, v]) => [k, k === "primary" ? boolean(v) : string(v)]),
  );
  return { ...record, value: string(record.value) };
}
function allowed(collection: Collection) {
  return [
    "externalId",
    "displayName",
    ...(collection === "Users" ? ["name", "userName", "active", "emails"] : ["members"]),
  ];
}
function kind(c: Collection) {
  return c === "Users" ? "User" : "Group";
}
export function attributes(raw: unknown, collection: Collection): Attributes {
  const out: Attributes = {};
  for (const [k, v] of fields(raw, [
    ...allowed(collection),
    ...(collection === "Users" ? [enterprise] : []),
    "schemas",
    "meta",
    "id",
  ])) {
    switch (k) {
      case "schemas":
        if (
          !Array.isArray(v) ||
          !v.includes(core + kind(collection)) ||
          v.some(
            (s) => s !== core + kind(collection) && !(collection === "Users" && s === enterprise),
          )
        )
          invalid("Unsupported resource schema");
        break;
      case "meta":
      case "id":
        break;
      case "active": {
        const lowered = typeof v === "string" ? v.toLowerCase() : v;
        out.active = lowered === "true" || (lowered !== "false" && boolean(v));
        break;
      }
      case "name":
        out.name = Object.fromEntries(fields(v, names).map(([n, s]) => [n, string(s)]));
        break;
      case "emails":
        if (!Array.isArray(v)) invalid("Expected email array");
        out.emails = v.map(parseEmail);
        if (out.emails.filter((e) => e.primary).length > 1)
          invalid("Only one email may be primary");
        break;
      case "members":
        if (!Array.isArray(v)) invalid("Expected member array");
        out.members = Array.from(new Set(v.map((m) => string(object(m).value))), (value) => ({
          value,
        }));
        break;
      case "userName":
      case "externalId":
      case "displayName":
        out[k] = string(v);
        break;
    }
  }
  if (collection === "Users") string(out.userName);
  else string(out.displayName);
  return out;
}

// Resolve paths before mutating the private draft. Only schema-defined keys can be written.
function edit(
  draft: Record<string, unknown>,
  collection: Collection,
  op: string,
  path: string,
  value: unknown,
) {
  if (
    collection === "Users" &&
    (path.toLowerCase() === enterprise.toLowerCase() ||
      path.toLowerCase().startsWith(`${enterprise.toLowerCase()}:`))
  ) {
    return;
  }
  const prefix = core + kind(collection) + ":";
  const local = path.toLowerCase().startsWith(prefix.toLowerCase())
    ? path.slice(prefix.length)
    : path;
  const match = /^([a-z]+)(?:\[(.+)\])?(?:\.([a-z]+))?$/i.exec(local);
  if (!match) invalid("Unsupported patch path", "invalidPath");
  const [, base, selector, sub] = match;
  if (["id", "meta", "schemas"].includes((base ?? "").toLowerCase()))
    invalid("Read-only attribute", "mutability");
  const key = field(base ?? "", allowed(collection));
  if (op !== "remove" && value === undefined) invalid("Missing patch value");
  if (selector || sub) {
    if (key === "name" && !selector && sub) {
      const child = field(sub, names);
      const name = { ...object(draft.name ?? {}) };
      if (op === "remove") {
        if (!(child in name)) invalid("Path has no target", "noTarget");
        delete name[child];
      } else name[child] = value;
      draft.name = name;
      return;
    }
    if (key !== "emails" && key !== "members") invalid("Unsupported complex path", "invalidPath");
    const keys = key === "emails" ? emailFields : ["value"];
    const matches = memberFilter(selector, collection);
    const child = sub && field(sub, keys);
    if (key === "members" && child) invalid("Member identifiers are immutable", "mutability");
    let found = false;
    const untouched = new Set<unknown>();
    const result: unknown[] = [];
    for (const item of Array.isArray(draft[key]) ? draft[key] : []) {
      const row = object(item);
      if (!matches(row)) {
        untouched.add(row);
        result.push(row);
        continue;
      }
      found = true;
      if (child) {
        const next = { ...row };
        if (op === "remove") delete next[child];
        else next[child] = value;
        result.push(next);
      } else if (op !== "remove") {
        if (key === "members" && object(value).value !== row.value)
          invalid("Member identifiers are immutable", "mutability");
        result.push(object(value));
      }
    }
    if (!found && op === "remove" && key === "members") return;
    if (!found) invalid("Path has no target", "noTarget");
    if (
      key === "emails" &&
      op !== "remove" &&
      (child === "primary" ? value === true : !child && object(value).primary === true)
    ) {
      draft[key] = result.map((item) =>
        !untouched.has(item) || !object(item).primary ? item : { ...object(item), primary: false },
      );
    } else draft[key] = result;
  } else if (op === "remove") {
    if (key === "members" && value !== undefined) {
      if (!Array.isArray(value)) invalid("Expected member array");
      const removed = new Set(value.map((m) => string(object(m).value)));
      draft.members = (Array.isArray(draft.members) ? draft.members : []).filter(
        (m) => !removed.has(string(object(m).value)),
      );
      return;
    }
    if (draft[key] === undefined) invalid("Path has no target", "noTarget");
    delete draft[key];
  } else if (op === "add" && (key === "members" || key === "emails")) {
    if (!Array.isArray(value)) invalid("Expected array");
    const previous = Array.isArray(draft[key]) ? draft[key] : [];
    const reset = key === "emails" && value.some((item) => parseEmail(item).primary);
    draft[key] = [
      ...previous.map((item) =>
        reset && object(item).primary ? { ...object(item), primary: false } : item,
      ),
      ...value,
    ];
  } else if (key === "name") draft.name = { ...object(draft.name ?? {}), ...object(value) };
  else draft[key] = value;
}

export function patch(
  current: Attributes,
  raw: unknown,
  collection: Collection,
  validateReferences: (data: Attributes) => void,
): Attributes {
  const body = object(raw);
  if (
    !Array.isArray(body.schemas) ||
    body.schemas.length !== 1 ||
    body.schemas[0] !== message + "PatchOp" ||
    !Array.isArray(body.Operations) ||
    !body.Operations.length
  )
    invalid("Expected PatchOp with Operations", "invalidSyntax");
  let draft: Record<string, unknown> = attributes(current, collection);
  for (const rawOperation of body.Operations) {
    const { op, path, value } = object(rawOperation);
    const verb = string(op).toLowerCase();
    if (!["add", "replace", "remove"].includes(verb))
      invalid("Unknown patch operation", "invalidSyntax");
    if (path !== undefined) edit(draft, collection, verb, string(path), value);
    else {
      if (verb === "remove") invalid("Remove requires a path", "noTarget");
      for (const [k, v] of Object.entries(object(value))) edit(draft, collection, verb, k, v);
    }
    // Validate each intermediate result so a later operation cannot hide an invalid write.
    const next = attributes(draft, collection);
    validateReferences(next);
    draft = next;
    if (draft.externalId !== current.externalId) invalid("externalId is immutable", "mutability");
  }
  return attributes(draft, collection);
}
