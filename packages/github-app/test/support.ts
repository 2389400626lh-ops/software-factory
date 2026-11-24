import { request } from "node:http";

/**
 * A fake PEM with the given body. The labels are assembled at runtime so no
 * key-shaped literal sits in the repo for the secret scanner to flag.
 */
export function fakePem(body: string, label = "RSA PRIVATE KEY", endLabel = label): string {
  const dashes = "-".repeat(5);
  return `${dashes}BEGIN ${label}${dashes}\n${body}\n${dashes}END ${endLabel}${dashes}\n`;
}

import {
  type CreateAppOptions,
  type CreatedApp,
  createAppFromManifest,
  type GitHubAppError,
  type Result,
} from "../src/index.ts";
import { type FakeGitHub, type OwnerVisit, visitAsOwner } from "../src/testing/index.ts";

export interface FlowRun {
  readonly result: Result<CreatedApp, GitHubAppError>;
  readonly startUrl: string | undefined;
  readonly visit: { ok: true; value: OwnerVisit } | { ok: false; error: unknown } | undefined;
  readonly lines: string[];
}

/** Runs the whole flow against a fake GitHub, with a scripted owner at the browser. */
export async function runFlow(
  fake: FakeGitHub,
  options: Partial<CreateAppOptions> = {},
  act: ((url: string) => Promise<OwnerVisit>) | null = visitAsOwner,
): Promise<FlowRun> {
  let startUrl: string | undefined;
  let visit: Promise<FlowRun["visit"]> | undefined;
  const lines: string[] = [];
  const result = await createAppFromManifest({
    owner: { kind: "user" },
    host: fake.host,
    print: (line) => lines.push(line),
    openBrowser: (url) => {
      startUrl = url;
      if (act !== null) {
        visit = act(url).then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      }
    },
    ...options,
  });
  return { result, startUrl, visit: await visit, lines };
}

/** True when nothing listens on the URL's port any more. */
export async function isClosed(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(2000) });
    return false;
  } catch {
    return true;
  }
}

/** A raw GET with a chosen Host header (fetch won't let tests set it). */
export function getWithHost(url: string, host: string): Promise<number> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: target.port,
        path: `${target.pathname}${target.search}`,
        headers: { host },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("error", reject);
    req.end();
  });
}
