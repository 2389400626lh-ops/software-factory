import { createSshProvider } from "@agentrail/sandbox/ssh";
import { sandboxConformance } from "@agentrail/sandbox/testkit";
import { describe, it } from "vitest";

sandboxConformance(
  { describe, it },
  "SSH",
  () => {
    const identityFile = process.env.SANDBOX_SSH_IDENTITY_FILE;
    const knownHostsFile = process.env.SANDBOX_SSH_KNOWN_HOSTS;
    if (!identityFile || !knownHostsFile) throw new Error("SSH fixture paths are missing");
    return createSshProvider({
      host: "127.0.0.1",
      port: Number(process.env.SANDBOX_SSH_PORT ?? 57122),
      user: "sandbox",
      identityFile,
      knownHostsFile,
    });
  },
  {
    ...(process.env.SANDBOX_REFERENCE_TESTS === "1" ? {} : { skip: "run fixtures/check.sh" }),
  },
);
