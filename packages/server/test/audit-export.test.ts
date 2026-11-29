import { generateKeyPairSync } from "node:crypto";
import {
  canonical,
  chained,
  commitRef,
  genesis,
  type LogCommit,
  mintWriterId,
} from "@agentrail/core";
import { appendOrgChange } from "@agentrail/directory";
import { expect, it } from "vitest";
import { exportAuditBundle, verifyAuditBundle, verifyOrgAuditBundle } from "../src/audit-export.ts";
export function auditFixture() {
  const scope = { tenantId: "tenant", teamId: "team" },
    rights = { teamWideExport: true, readRestricted: true };
  const key = generateKeyPairSync("ed25519");
  const signing = { key: key.privateKey, keyId: "test-audit", issuedAt: "2026-11-29T12:00:00Z" };
  const commits: LogCommit[] = [],
    writer = "primary",
    successor = { node: "replica", key: "test-key-replica" };
  function add(body: Omit<LogCommit, "chain" | "events" | "hlc">) {
    const commit = chained(commits.at(-1)?.chain ?? genesis(writer), {
      ...body,
      events: [],
      hlc: "test-clock",
    }).commit;
    commits.push(commit);
    return commitRef(commit);
  }
  add({
    writer,
    seq: 1,
    authority: {
      kind: "start",
      baseline: { events: 0, receipts: 0, rows: 0 },
      authority: { how: "initial", epoch: 1, writer, coordinator: writer, key: "test-key-primary" },
    },
  });
  const adopted = add({
    writer,
    seq: 2,
    authority: { kind: "retire", epoch: 1, successor, inFlight: [] },
  });
  const next = mintWriterId(2, successor.key);
  add({
    writer: next,
    seq: 1,
    authority: {
      kind: "promote",
      authority: {
        how: "handoff",
        epoch: 2,
        writer: next,
        adopted,
        coordinator: successor.node,
        key: successor.key,
      },
    },
  });
  return { scope, rights, commits, signing, key };
}
it("verifies exact bytes, writer transitions, scope and independent checkpoint offline", () => {
  const { scope, rights, commits, signing, key } = auditFixture();
  const { bundle, checkpoint } = exportAuditBundle(scope, rights, commits, signing);
  expect(verifyAuditBundle(Buffer.from(bundle), key.publicKey, { ...scope, checkpoint }).ok).toBe(
    true,
  );
  const lines = bundle.trimEnd().split("\n");
  for (const bad of [
    bundle.slice(0, -1),
    `${bundle}\n`,
    bundle.replace("primary", "changed"),
    `${lines.slice(1).join("\n")}\n`,
    `${[lines[1], lines[0], ...lines.slice(2)].join("\n")}\n`,
    bundle.replace(canonical(checkpoint), canonical({ ...checkpoint, ed25519: "invalid" })),
  ])
    expect(verifyAuditBundle(bad, key.publicKey).ok).toBe(false);
  expect(verifyAuditBundle(bundle, key.publicKey, { ...scope, tenantId: "other" }).ok).toBe(false);
  const old = exportAuditBundle(scope, rights, commits.slice(0, 1), signing);
  expect(verifyAuditBundle(old.bundle, key.publicKey, { ...scope, checkpoint }).ok).toBe(false);
  expect(() => exportAuditBundle(scope, rights, commits.slice(1), signing)).toThrow();
  for (const denied of [
    { ...rights, readRestricted: false },
    { ...rights, teamWideExport: false },
  ])
    expect(() => exportAuditBundle(scope, denied, commits, signing)).toThrow();
});

it("exports the optional org history only with independent authority and a scoped key", () => {
  const f = auditFixture(),
    orgKey = generateKeyPairSync("ed25519");
  const history = appendOrgChange(
    { entries: [], pending: [] },
    {
      expectedRevision: 0,
      actor: "team.owner",
      reason: "provision",
      action: "initialize",
      next: { tenantId: "tenant", orgId: "org", teams: [], grants: [] },
    },
    0,
  );
  const input = {
    orgWideExport: true,
    readRestricted: true,
    key: orgKey.privateKey,
    entries: history.entries,
  };
  const team = exportAuditBundle(f.scope, f.rights, f.commits, f.signing, input);
  const org = team.org;
  if (!org) throw Error("Missing org export");
  expect(verifyOrgAuditBundle(org.bundle, orgKey.publicKey, org.checkpoint)).toBe(true);
  expect(
    verifyOrgAuditBundle(
      org.bundle.replace("provision", "modified"),
      orgKey.publicKey,
      org.checkpoint,
    ),
  ).toBe(false);
  expect(verifyOrgAuditBundle(org.bundle, f.key.publicKey, org.checkpoint)).toBe(false);
  expect(() =>
    exportAuditBundle(f.scope, f.rights, f.commits, f.signing, { ...input, readRestricted: false }),
  ).toThrow();
});
