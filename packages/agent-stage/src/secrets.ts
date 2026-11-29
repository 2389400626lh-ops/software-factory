import { createSecretGuard as harnessGuard, type SecretGuard } from "@agentrail/harness/secrets";

export { redactDeep, type SecretGuard, sessionUrlSecrets } from "@agentrail/harness/secrets";

/** A complete line is a safe literal-match boundary only when every registered spelling
 * is single-line. Unknown guard implementations require scanning the whole command. */
const singleLine = new WeakMap<SecretGuard, boolean>();
export const canScanControlLines = (guard: SecretGuard) => singleLine.get(guard) === true;
export function createSecretGuard(): SecretGuard {
  const base = harnessGuard();
  const guard: SecretGuard = {
    ...base,
    addCredential(value) {
      if (value.includes("\n")) singleLine.set(guard, false);
      base.addCredential(value);
    },
    addRedaction(value) {
      if (value.includes("\n")) singleLine.set(guard, false);
      base.addRedaction(value);
    },
  };
  singleLine.set(guard, true);
  return guard;
}
