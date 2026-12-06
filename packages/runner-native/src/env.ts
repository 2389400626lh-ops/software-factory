const guestKey = /^[A-Z][A-Z0-9_]*$/;
const hostKey = /^(?:WSL|SSH|GIT_|LD_|DYLD_|AGENT|NODE_|BUN_|PYTHON|NPM_|AWS_|AZURE_|GOOGLE_)/;
const hostPaths = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_RUNTIME_DIR",
  "TEMP",
  "TMP",
  "TMPDIR",
  "ENV",
  "BASH_ENV",
  "ZDOTDIR",
]);

/** Only explicit job values are consumed. Guest base paths belong to the driver/image. */
export function guestEnvironment(
  allow: readonly string[],
  ...inputs: readonly (Readonly<Record<string, string>> | undefined)[]
): Record<string, string> {
  const env: Record<string, string> = Object.create(null);
  for (const name of allow) {
    if (!guestKey.test(name) || hostKey.test(name) || hostPaths.has(name)) continue;
    for (const input of inputs) {
      if (input && Object.hasOwn(input, name)) {
        const value = input[name];
        if (typeof value === "string" && !value.includes("\0")) env[name] = value;
      }
    }
  }
  return env;
}

const canaryChannels = ["env", "files", "credentialHelpers", "agentSockets"] as const;
export type CanaryChannel = (typeof canaryChannels)[number];
export type CanaryProbe = (
  channel: CanaryChannel,
) => Promise<"denied" | "visible" | "inconclusive">;
export type CanaryResults = Record<CanaryChannel, boolean>;

export async function verifyCanary(probe: CanaryProbe): Promise<CanaryResults> {
  async function denied(channel: CanaryChannel) {
    try {
      return (await probe(channel)) === "denied";
    } catch {
      return false;
    }
  }
  return {
    env: await denied("env"),
    files: await denied("files"),
    credentialHelpers: await denied("credentialHelpers"),
    agentSockets: await denied("agentSockets"),
  };
}
