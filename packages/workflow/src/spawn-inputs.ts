import { checkExpression, fromJsonSchema } from "@agentrail/cel";
import {
  type ArtifactDecl,
  type HandoffBinding,
  type Principal,
  type SpawnStage,
  type Stage,
  validHandoffBindings,
  type WorkflowSpec,
} from "@agentrail/contracts";
import { canonical, hashBytes } from "./canonical.ts";
import type { Result } from "./contract.ts";
/**
 * What a spawn stage's `from` names (`OutputRef`): the output, and the stage that writes it when
 * the reference is qualified (`<stage>.<output>`). Compile checks the reference and the decider
 * resolves it through this one reading, so the two can't differ.
 */
export function taskSource(from: string): { name: string; producer?: string } {
  const dot = from.lastIndexOf(".");
  return dot < 0 ? { name: from } : { name: from.slice(dot + 1), producer: from.slice(0, dot) };
}

/** Qualify body-local producer references using the execution stage's enclosing loop. */
export function scopedSpawnStage(stage: SpawnStage, top: readonly Stage[]): SpawnStage {
  const loop = top.find((s) => s.kind === "loop" && stage.id.startsWith(s.id + "."));
  if (loop?.kind !== "loop") return stage;
  const qualify = (ref: string) =>
    loop.body.some((s) => s.id === taskSource(ref).producer) ? `${loop.id}.${ref}` : ref;
  return {
    ...stage,
    ...(stage.from && { from: qualify(stage.from) }),
    ...(stage.inputs && { inputs: stage.inputs.map(qualify) }),
  };
}

export type SpawnInput = {
  ref: string;
  name: string;
  type: string;
  schemaDigest: string;
  sensitivity: HandoffBinding["classification"];
};

const refused = (message: string) => ({
  ok: false as const,
  error: { code: "spawn_refused", message },
});

export function compileSpawnInputs(
  refs: readonly string[],
  artifacts: Record<string, ArtifactDecl>,
  earlier: readonly Stage[],
  accepted: WorkflowSpec["inputs"],
): Result<SpawnInput[]> {
  if (refs.length > 16) return refused("At most 16 handoff inputs may be bound.");
  const inputs: SpawnInput[] = [];
  for (const ref of refs) {
    const { name, producer } = taskSource(ref);
    const declaration = Object.hasOwn(artifacts, name) ? artifacts[name] : undefined;
    const target = accepted && Object.hasOwn(accepted, name) ? accepted[name] : undefined;
    if (
      !declaration?.schema_digest ||
      declaration.schema_digest !== target?.schema_digest ||
      declaration.type !== target.type ||
      inputs.some((input) => input.name === name)
    )
      return refused(
        `Input ${ref} needs a unique name and matching producer and child type and schema pins.`,
      );
    if (
      !earlier.some(
        (s) => s.kind === "agent" && s.outputs.includes(name) && (!producer || s.id === producer),
      )
    )
      return refused(`No earlier agent produces input ${ref}.`);
    const shape = declaration.schema ? fromJsonSchema(declaration.schema) : "dyn";
    // The loop prefix is an execution identity. CEL reads the local stage name in the template.
    const localProducer = producer?.split(".").at(-1);
    const checked = checkExpression({
      site: "spawn-input",
      expression: localProducer ? `${localProducer}.${name}` : ref,
      expect: "any",
      variables: localProducer ? { [localProducer]: { [name]: shape } } : { [name]: shape },
    });
    if (!checked.ok) return refused(checked.message);
    inputs.push({
      ref,
      name,
      type: declaration.type,
      schemaDigest: target.schema_digest,
      sensitivity: declaration.sensitivity ?? "normal",
    });
  }
  return { ok: true, value: inputs };
}

export type HandoffScope = {
  parentRunId: string;
  childRunId: string;
  workflow: string;
  caller: Principal;
  /** The destination already fixed on the child, when admitting or reading it. */
  targetRepo?: string;
};

export type HandoffDestination = { teamId: string; repo: string };

/** Facts from a trusted publication catalog and current directory, never task/body metadata.
 * inspect must bind both grants to the supplied principals, tenant/team, retained object and roles.
 * The output floor covers every destination, including forge-visible PR text.
 */
export interface HandoffAuthority {
  inspect(
    scope: HandoffScope,
    input: Pick<SpawnInput, "name" | "type" | "schemaDigest">,
    hash: string,
  ):
    | {
        binding: HandoffBinding;
        sourceClassification: HandoffBinding["classification"];
        callerCanRead: boolean;
        childCanRead: boolean;
        sameTenantAndTeam: boolean;
        /**
         * A live policy/grant for this exact scope and publication, resolved by the authority.
         * The pinned target repo and directory team are immutable for this child and binding.
         * Rechecking policy can revoke the grant, but cannot retarget an existing publication.
         */
        crossTeam?: {
          source: { tenantId: string; teamId: string };
          target: { tenantId: string; teamId: string; repo: string };
          authorized: boolean;
        };
        retained: boolean;
        restrictedOutputsEnforced: boolean;
        /** Verified publication attestations for canonical, redacted JSON. */
        validated: { hash: string; schemaDigest: string; redacted: true };
        scan: { hash: string; evidenceHash: string; result: "pass" | "fail" };
        approval?: {
          id: string;
          actor: Principal;
          sourceHash: string;
          derivativeHash: string;
          canReadSource: boolean;
        };
      }
    | undefined;
  /** A bounded read of the approved object. Recheck scope, grants and retention at the read. */
  read(
    scope: HandoffScope,
    binding: HandoffBinding,
    maxBytes: number,
  ): Promise<Uint8Array | undefined>;
}

function allowedTeamScope(facts: NonNullable<ReturnType<HandoffAuthority["inspect"]>>) {
  const grant = facts.crossTeam;
  if (!grant) return facts.sameTenantAndTeam === true;
  const { source, target } = grant;
  return (
    grant.authorized === true &&
    !!source.tenantId &&
    source.tenantId === target.tenantId &&
    !!source.teamId &&
    !!target.teamId &&
    !!target.repo &&
    source.teamId !== target.teamId
  );
}

export function authorizeSpawnHandoff(
  authority: HandoffAuthority | undefined,
  scope: HandoffScope,
  inputs: readonly SpawnInput[],
  artifact: (
    input: SpawnInput,
    index: number,
  ) => { hash: string; type: string; sizeBytes: number } | undefined,
): Result<{ bindings: HandoffBinding[]; destination?: HandoffDestination }> {
  if (inputs.length > 16) return refused("Too many planned handoff inputs.");
  const bindings: HandoffBinding[] = [];
  let destination: HandoffDestination | undefined;
  for (const [i, input] of inputs.entries()) {
    const record = artifact(input, i);
    if (!record || record.type !== input.type || record.sizeBytes > 16384)
      return refused(`Input ${input.name} is missing, oversized or has another type.`);
    const facts = authority?.inspect(scope, input, record.hash);
    const binding = facts?.binding;
    if (
      !facts ||
      !binding ||
      !facts.retained ||
      !allowedTeamScope(facts) ||
      (facts.sourceClassification !== "normal" && facts.sourceClassification !== "restricted") ||
      !facts.callerCanRead ||
      !facts.childCanRead ||
      binding.hash !== record.hash ||
      binding.sizeBytes !== record.sizeBytes ||
      binding.name !== input.name ||
      binding.type !== input.type ||
      binding.schemaDigest !== input.schemaDigest ||
      facts.validated?.redacted !== true ||
      facts.validated.hash !== binding.hash ||
      facts.validated.schemaDigest !== binding.schemaDigest ||
      !binding.secretScan ||
      facts.scan?.result !== "pass" ||
      facts.scan.hash !== binding.hash ||
      facts.scan.evidenceHash !== binding.secretScan.evidenceHash
    )
      return refused(`Input ${input.name} lacks matching publication, scan or read grants.`);
    const restricted =
      facts.sourceClassification === "restricted" || input.sensitivity === "restricted";
    if (binding.classification === "restricted" && !facts.restrictedOutputsEnforced)
      return refused("The child cannot enforce restricted output classification.");
    if (restricted || binding.sanitizationApprovalId !== undefined) {
      const a = facts.approval;
      if (
        !binding.sanitizationApprovalId ||
        !a ||
        a.actor?.kind !== "user" ||
        !a.canReadSource ||
        a.id !== binding.sanitizationApprovalId ||
        a.sourceHash !== binding.sourceHash ||
        a.derivativeHash !== binding.hash
      )
        return refused("Missing source-authorized approval for the exact derivative.");
    }
    const target = facts.crossTeam?.target;
    const routed = target && { teamId: target.teamId, repo: target.repo };
    if (
      (routed && scope.targetRepo !== undefined && routed.repo !== scope.targetRepo) ||
      (i > 0 && (destination?.repo !== routed?.repo || destination?.teamId !== routed?.teamId))
    )
      return refused("Handoff inputs disagree on the destination team or repository.");
    destination = routed;
    bindings.push(structuredClone(binding));
  }
  return validHandoffBindings(bindings)
    ? { ok: true, value: { bindings, ...(destination && { destination }) } }
    : refused("Invalid handoff bindings or byte limit exceeded.");
}

export function authorizeSpawnInputs(
  ...args: Parameters<typeof authorizeSpawnHandoff>
): Result<HandoffBinding[]> {
  const checked = authorizeSpawnHandoff(...args);
  return checked.ok ? { ok: true, value: checked.value.bindings } : checked;
}

/** Reads only after whole-list metadata admission. Verify the bytes used by the child. */
export async function readSpawnInput(
  authority: HandoffAuthority,
  scope: HandoffScope,
  input: SpawnInput,
  binding: HandoffBinding,
): Promise<Result<unknown>> {
  const checked = authorizeSpawnInputs(authority, scope, [input], () => binding);
  if (!checked.ok || canonical(checked.value[0]) !== canonical(binding))
    return refused("The planned handoff is no longer authorized.");
  const bytes = await authority.read(scope, binding, binding.sizeBytes);
  if (!bytes || bytes.length !== binding.sizeBytes || hashBytes(bytes) !== binding.hash)
    return refused("The bounded handoff bytes differ from the plan.");
  try {
    const encoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const value: unknown = JSON.parse(encoded);
    if (canonical(value) === encoded) return { ok: true, value };
  } catch {
    /* A publication must contain canonical UTF-8 JSON. */
  }
  return refused("Invalid canonical handoff JSON.");
}

/** Every artifact produced after a restricted handoff inherits its classification. */
export function spawnOutputSensitivity(
  bindings: readonly HandoffBinding[] | undefined,
  declared: HandoffBinding["classification"] = "normal",
): HandoffBinding["classification"] {
  return bindings?.some((input) => input.classification === "restricted") ? "restricted" : declared;
}

/** The submit transaction checks the active child contract and live grants once more. */
export function admitSpawnInputs(
  authority: HandoffAuthority | undefined,
  scope: HandoffScope,
  accepted: WorkflowSpec["inputs"],
  bindings: readonly HandoffBinding[],
): ReturnType<typeof authorizeSpawnHandoff> {
  const declarations: SpawnInput[] = [];
  for (const b of bindings) {
    const target = accepted && Object.hasOwn(accepted, b.name) && accepted[b.name];
    if (!target || target.type !== b.type || target.schema_digest !== b.schemaDigest)
      return refused("The active child contract no longer accepts the planned binding.");
    declarations.push({
      name: b.name,
      ref: b.name,
      type: target.type,
      schemaDigest: target.schema_digest,
      sensitivity: b.classification,
    });
  }
  const checked = authorizeSpawnHandoff(
    authority,
    scope,
    declarations,
    (_, index) => bindings[index],
  );
  return checked.ok && canonical(checked.value.bindings) === canonical(bindings)
    ? checked
    : refused("Spawn input authorization changed before child creation.");
}
