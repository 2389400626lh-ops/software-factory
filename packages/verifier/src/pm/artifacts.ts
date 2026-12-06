import { canonicalJson, digestOfSync, sha256HexSync } from "@agentrail/gates";
import issueSetSchema from "../../../../packs/pm/skills/pm/schemas/issue-set.v1.json" with {
  type: "json",
};
import specSchema from "../../../../packs/pm/skills/pm/schemas/spec.v1.json" with { type: "json" };

export interface PmSpec {
  version: 1;
  title: string;
  requirements: { id: string; text: string }[];
}

export interface PmIssue {
  key: string;
  title: string;
  body: string;
  requirement_ids: string[];
  depends_on: string[];
}

export interface PmIssueSet {
  version: 1;
  spec_hash: string;
  issues: PmIssue[];
}

export interface PmIssueSetEvidence {
  specBytes: Uint8Array | null;
  specHash: string;
  issueSetBytes: Uint8Array | null;
  issueSetHash: string;
}

export const pmSpecSchemaDigest = digestOfSync(specSchema);
export const pmIssueSetSchemaDigest = digestOfSync(issueSetSchema);

const specFields = specSchema.properties;
const requirementFields = specFields.requirements.items.properties;
const issueFields = issueSetSchema.properties.issues.items.properties;
const keyPattern = new RegExp(requirementFields.id.pattern);
const hashPattern = new RegExp(issueSetSchema.properties.spec_hash.pattern);
const clarification =
  /\?{3,}|\?(?=["')\]]*(?:\s|$))|\b(?:TBD|TODO|OPEN[\s_-]+QUESTIONS?)\b|\[\s*NEEDS\s+CLARIFICATION\s*\]/i;
const response = /^the\s+\S(?:.*?\S)?\s+shall\s+\S.*$/i;
const trigger = /^(When|While|If|Where)\s+(\S.*?),\s+((?:then\s+)?the\s+.+)$/i;

function ears(value: string): boolean {
  const sentence = value.trim();
  if (response.test(sentence)) return true;
  const match = trigger.exec(sentence);
  if (!match?.[2]?.trim() || !match[3]) return false;
  const consequent = match[3];
  if (match[1]?.toLowerCase() !== "if") return response.test(consequent);
  return /^then\s+/i.test(consequent) && response.test(consequent.replace(/^then\s+/i, ""));
}

function fields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function text(value: unknown, max: number): value is string {
  return typeof value === "string" && Array.from(value).length <= max && /\S/.test(value);
}

function key(value: unknown): value is string {
  return typeof value === "string" && keyPattern.test(value);
}

function keys(value: unknown, min: number, max: number): value is string[] {
  return (
    Array.isArray(value) &&
    value.length >= min &&
    value.length <= max &&
    value.every(key) &&
    new Set(value).size === value.length
  );
}

function isSpec(value: unknown): value is PmSpec {
  return (
    fields(value, specSchema.required) &&
    value.version === 1 &&
    text(value.title, specFields.title.maxLength) &&
    Array.isArray(value.requirements) &&
    value.requirements.length >= specFields.requirements.minItems &&
    value.requirements.length <= specFields.requirements.maxItems &&
    value.requirements.every(
      (item: unknown) =>
        fields(item, specFields.requirements.items.required) &&
        key(item.id) &&
        text(item.text, requirementFields.text.maxLength),
    )
  );
}

function isIssueSet(value: unknown): value is PmIssueSet {
  const { issues } = issueSetSchema.properties;
  return (
    fields(value, issueSetSchema.required) &&
    value.version === 1 &&
    typeof value.spec_hash === "string" &&
    hashPattern.test(value.spec_hash) &&
    Array.isArray(value.issues) &&
    value.issues.length >= issues.minItems &&
    value.issues.length <= issues.maxItems &&
    value.issues.every(
      (item: unknown) =>
        fields(item, issues.items.required) &&
        key(item.key) &&
        text(item.title, issueFields.title.maxLength) &&
        text(item.body, issueFields.body.maxLength) &&
        keys(
          item.requirement_ids,
          issueFields.requirement_ids.minItems,
          issueFields.requirement_ids.maxItems,
        ) &&
        keys(item.depends_on, issueFields.depends_on.minItems, issueFields.depends_on.maxItems),
    )
  );
}

// Bound the read before decoding. Both the bytes and their canonical JSON must match the binding.
function readArtifact(bytes: Uint8Array | null, hash: string): unknown {
  if (!bytes?.length || bytes.length > 1024 * 1024 || !hashPattern.test(hash)) return;
  try {
    const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (`sha256:${sha256HexSync(json)}` !== hash) return;
    const value: unknown = JSON.parse(json);
    if (canonicalJson(value) === json) return value;
  } catch {
    // Malformed or noncanonical JSON is an invalid artifact.
  }
}

const fail = (reason: string) => ({ ok: false as const, reason });

export function validatePmSpec(bytes: Uint8Array | null, hash: string) {
  const value = readArtifact(bytes, hash);
  if (!isSpec(value)) return fail("Spec schema or canonical hash is invalid");
  if (new Set(value.requirements.map(({ id }) => id)).size !== value.requirements.length)
    return fail("Duplicate requirement ID");
  if (
    clarification.test(value.title) ||
    value.requirements.some(({ text }) => clarification.test(text))
  )
    return fail("Spec contains unresolved clarifications");
  if (!value.requirements.every(({ text }) => ears(text)))
    return fail("Requirements must use EARS syntax");
  return { ok: true as const, value };
}

export function validatePmIssueSet(evidence: PmIssueSetEvidence) {
  const { specBytes, specHash, issueSetBytes, issueSetHash } = evidence;
  const spec = validatePmSpec(specBytes, specHash);
  if (!spec.ok) return spec;
  const set = readArtifact(issueSetBytes, issueSetHash);
  if (!isIssueSet(set) || set.spec_hash !== specHash)
    return fail("Issue set schema, canonical hash or current spec binding is invalid");

  const requirements = new Set(spec.value.requirements.map(({ id }) => id));
  const remaining = new Set(requirements);
  const issueKeys = new Set(set.issues.map((issue) => issue.key));
  if (issueKeys.size !== set.issues.length) return fail("Duplicate issue key");
  for (const issue of set.issues) {
    if (clarification.test(issue.title) || clarification.test(issue.body))
      return fail("Issue set contains unresolved clarifications");
    if (issue.depends_on.some((id) => id === issue.key || !issueKeys.has(id)))
      return fail("Issue has a self-dependency or unknown dependency");
    for (const id of issue.requirement_ids) {
      if (!requirements.has(id)) return fail("Issue references an unknown requirement");
      remaining.delete(id);
    }
  }
  if (remaining.size) return fail("Spec contains requirements with no issue");
  const ordered: PmIssue[] = [];
  const completed = new Set<string>();
  while (ordered.length < set.issues.length) {
    const next = set.issues.find(
      (issue) => !completed.has(issue.key) && issue.depends_on.every((id) => completed.has(id)),
    );
    if (!next) return fail("Issue dependencies contain a cycle");
    ordered.push(next);
    completed.add(next.key);
  }
  return { ok: true as const, value: { specHash, issues: ordered } };
}
