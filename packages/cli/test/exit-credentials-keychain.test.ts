// Synthetic Keychain input for the coordinator's vault key in ADR-0006.
import { expect, it } from "vitest";
import { matches } from "../../redteam/test/exit-credentials-canary.ts";
import { keychainSecretStore } from "../src/up-secrets.ts";

it("writes the coordinator vault key to security stdin without putting it in argv or diagnostics", async () => {
  const key = "test-token-vault-key";
  const secrets = new Map([["vault key", key]]);
  const calls: { argv: string[]; stdin: string[] }[] = [];
  const store = keychainSecretStore(async (command, args, input) => {
    calls.push({
      argv: matches(JSON.stringify([command, ...args]), secrets),
      stdin: matches(input ?? "", secrets),
    });
    // The real Keychain can echo its command. Treat the subprocess output as private.
    return { code: 1, stdout: "", stderr: input ?? "" };
  });
  const diagnostic = await store.set("mcp.vault_key", key).then(
    () => {
      throw Error("fixture did not refuse the write");
    },
    (error: Error) => error.message,
  );
  expect(calls).toEqual([{ argv: [], stdin: ["vault key"] }]);
  expect(diagnostic).toBe("could not store mcp.vault_key in the macOS Keychain");
  expect(matches(diagnostic, secrets)).toEqual([]);
});
