import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { dockerOwnerLabels } from "@agentrail/sandbox/docker";
import { VerifierError } from "./checkout.ts";

export const GITLEAKS_VERSION = "8.30.1";
export const GITLEAKS_DOCKER_IMAGE =
  "zricethezav/gitleaks@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f";
const executableDigests = new Set([
  "88f91962aa2f93ac6ab281d553b9e125f5197bbbce38f9f2437f7299c32e5509", // release Linux amd64
  "db4d43dd4ab54f047a2d18d210a8d2294e2e5cc26d1e26a299a9675916f5647d", // OCI Linux arm64
  "09d435057df51b800201bc3bbe0820554b1cac3cd98162e9e02b20c8b441b5bd", // OCI Linux amd64
  "ba52fb1bfabbcde42f032afad3d6e0b19dff8ed105229a16e7caa338bbc0e84f", // release macOS arm64
]);

const exec = promisify(execFile);

export async function scannerBinary(
  kind: "docker" | "local",
  signal: AbortSignal,
  path?: string,
  namePrefix = "agentrail-verifier",
) {
  let binary: Buffer;
  if (path) {
    binary = await readFile(path, { signal });
  } else if (kind === "docker") {
    const name = `${namePrefix}-gitleaks-${randomUUID()}`;
    const env = { PATH: process.env.PATH, HOME: process.env.HOME };
    try {
      const { stdout } = await exec(
        "docker",
        [
          "run",
          "--rm",
          "--network",
          "none",
          "--name",
          name,
          ...Object.entries(dockerOwnerLabels(namePrefix)).flatMap(([key, value]) => [
            "--label",
            `${key}=${value}`,
          ]),
          "--entrypoint",
          "cat",
          GITLEAKS_DOCKER_IMAGE,
          "/usr/bin/gitleaks",
        ],
        { signal, env, encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
      );
      binary = stdout;
    } catch {
      // A cancelled Docker client does not necessarily stop its container.
      await exec("docker", ["rm", "--force", name], { env }).catch(() => {});
      signal.throwIfAborted();
      throw new VerifierError("Could not obtain the pinned gitleaks image");
    }
  } else {
    throw new VerifierError("Local secret scanning requires a pinned gitleaks executable path");
  }
  if (!executableDigests.has(createHash("sha256").update(binary).digest("hex"))) {
    throw new VerifierError(`gitleaks must match a pinned ${GITLEAKS_VERSION} executable checksum`);
  }
  return binary;
}
