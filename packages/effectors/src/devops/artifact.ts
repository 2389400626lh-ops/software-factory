export type TerraformTarget = {
  account: string;
  workspace: string;
  base: string;
  state: string;
  provider_lock: string;
  module_lock: string;
};
export type SavedPlanArtifact = TerraformTarget & {
  binary_hash: string;
  json_hash: string;
  resources_deleted: number;
  touches_iam: boolean;
};

const digest = (s: unknown) => typeof s === "string" && /^sha256:[a-f0-9]{64}$/.test(s);
export function validTarget(value: TerraformTarget) {
  return (
    [value.account, value.workspace, value.base, value.state].every(
      (s) => typeof s === "string" && s.trim().length > 0,
    ) &&
    digest(value.provider_lock) &&
    digest(value.module_lock)
  );
}
export function readManifest(bytes: Uint8Array): SavedPlanArtifact | undefined {
  const value = JSON.parse(new TextDecoder().decode(bytes));
  if (
    !value ||
    Object.keys(value).length !== 10 ||
    !validTarget(value) ||
    !digest(value.binary_hash) ||
    !digest(value.json_hash) ||
    !Number.isSafeInteger(value.resources_deleted) ||
    value.resources_deleted < 0 ||
    typeof value.touches_iam !== "boolean"
  )
    return undefined;
  return value;
}

export function sameTarget(approved: TerraformTarget, current: TerraformTarget) {
  return (
    validTarget(approved) &&
    (["account", "workspace", "state", "base", "provider_lock", "module_lock"] as const).every(
      (k) => approved[k] === current[k],
    )
  );
}
