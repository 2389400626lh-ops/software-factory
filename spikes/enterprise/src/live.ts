import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { qualify } from "@agentrail/runner-native";
import { type Capability, matrix } from "./matrix.ts";

export type LiveResult = {
  status: "pass" | "fail" | "skipped";
  clean: boolean;
  versions: Record<string, string>;
  observations: string[];
  skips: string[];
};

/** A deployment-owned driver runs checks in the nominated cell and independently verifies teardown.
 * Only enumerated check names and numeric product versions cross into the public report. */
export interface EnterpriseLiveDriver {
  probe(target: string): Promise<{
    capability: Capability;
    versions: Record<string, string>;
    checks: Record<string, boolean>;
    timingsMs?: { denyNewCalls: number; closeActiveStreams: number };
  }>;
  cleanup(target: string): Promise<boolean>;
}
// These are the deployment components whose versions the release reviewer compares.
export const liveComponents = {
  nats: ["nats"],
  kubernetes: ["kubernetes", "cni", "csi"],
  residency: ["cell"],
  scim: ["directory"],
  forges: ["azure-devops", "forgejo"],
  jira: ["jira"],
  teams: ["teams"],
  "id-jag": ["profile"],
  "native-macos": ["backend"],
  "native-windows": ["backend"],
  "model-withdrawal": ["proxy"],
  temporal: ["server", "worker"],
  "change-groups": ["coordinator"],
  "solo-absence": ["cli"],
} satisfies Record<Capability, string[]>;

export function liveVariables(cap: Capability) {
  const prefix = "SF_ENTERPRISE_" + cap.toUpperCase().replaceAll("-", "_");
  return { target: prefix + "_TARGET", driver: prefix + "_DRIVER" };
}
export async function runLive(
  cap: Capability,
  live: boolean,
  env: NodeJS.ProcessEnv,
): Promise<LiveResult> {
  const result: LiveResult = {
    status: "skipped",
    clean: true,
    versions: {},
    observations: [],
    skips: [],
  };
  const vars = liveVariables(cap),
    path = env[vars.driver],
    target = env[vars.target];
  if (!path || !target) {
    result.skips.push(
      "Live environment unconfigured (" + vars.target + " and " + vars.driver + " required)",
    );
    return result;
  }
  if (!live) {
    result.skips.push("Live environment configured; --live required");
    return result;
  }
  result.status = "fail";
  result.clean = false;
  try {
    if (!isAbsolute(path)) throw Error();
    if (cap === "native-macos" || cap === "native-windows") {
      if (process.platform !== (cap === "native-macos" ? "darwin" : "win32")) throw Error();
      const report = await qualify({
        args: ["--backend=" + target, "--driver=" + path],
        load: async (file) => (await import(pathToFileURL(file).href)).createQualificationDriver(),
      });
      result.clean =
        !!report.cleanup &&
        !report.errors.includes("cleanup-unverified") &&
        !report.errors.includes("sandbox-teardown");
      if (!report.ok || !result.clean) throw Error();
      result.observations.push(...matrix[cap].checks.map((check) => "Live pass: " + check));
      // The backend's keys/strings may contain host-specific or sensitive metadata.
      const versions = Object.values(report.backendVersions);
      if (!versions.length || versions.some((v) => !/^v?\d+(?:\.\d+){0,4}$/.test(v))) throw Error();
      versions.forEach((v, i) => {
        result.versions["backend-" + i] = v;
      });
    } else {
      const driver: EnterpriseLiveDriver = await import(pathToFileURL(path).href);
      if (typeof driver.probe !== "function" || typeof driver.cleanup !== "function") throw Error();
      try {
        const report = await driver.probe(target);
        if (report.capability !== cap) throw Error();
        for (const component of liveComponents[cap]) {
          const version = report.versions[component];
          if (typeof version !== "string" || !/^v?\d+(?:\.\d+){0,4}$/.test(version)) throw Error();
          result.versions[component] = version;
        }
        for (const check of matrix[cap].checks) {
          if (report.checks[check] !== true) throw Error();
          result.observations.push("Live pass: " + check);
        }
        if (cap === "model-withdrawal") {
          for (const name of ["denyNewCalls", "closeActiveStreams"] as const) {
            const ms = report.timingsMs?.[name];
            if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) throw Error();
            result.observations.push(name + "=" + ms + " ms");
          }
        }
      } finally {
        result.clean = (await driver.cleanup(target)) === true;
      }
      if (!result.clean) throw Error();
    }

    result.status = "pass";
  } catch {
    result.skips.push("Live qualification failed or evidence incomplete");
  }
  return result;
}
