import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { guardSinkCall, type PlacementRegistry } from "@agentrail/residency";
import { TemporalFailure } from "./replay.ts";
import { decodeRequest, decodeResponse, frameReader, type TemporalTransport } from "./rpc.ts";

export interface TemporalWorkerOptions {
  cellId: string;
  region: string;
  workflowVersions: readonly string[];
  placement: Pick<PlacementRegistry, "lookup">;
  executable?: string;
  /** Trusted deployment module exporting a TemporalVersionRegistry named workflowVersions. */
  versionRegistryPath?: string;
}
function launch(options: TemporalWorkerOptions) {
  const child = spawn(
    options.executable ?? "node",
    [
      fileURLToPath(new URL("./worker-entry.ts", import.meta.url)),
      options.cellId,
      options.versionRegistryPath ?? "",
      ...options.workflowVersions,
    ],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  let dead = false;
  const pending = new Map<
    number,
    { resolve: (line: string) => void; reject: (error: Error) => void }
  >();
  function stop() {
    if (dead) return;
    dead = true;
    child.kill("SIGKILL");
    for (const p of pending.values()) p.reject(new Error("Temporal worker unavailable"));
    pending.clear();
  }
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => {
      stop();
      resolve();
    }),
  );
  const receive = frameReader((line) => {
    const { id } = decodeResponse(line);
    const p = pending.get(id);
    if (!p) throw new Error("Unexpected worker response");
    pending.delete(id);
    p.resolve(line);
  });
  child.stdout.on("data", (chunk: Buffer) => {
    try {
      receive(chunk);
    } catch {
      stop();
    }
  });
  child.stdout.on("end", stop);
  child.stdin.on("error", stop);
  child.on("error", stop);
  child.on("exit", stop);
  return {
    pid: child.pid,
    stop,
    closed,
    async exchange(line: string) {
      if (dead) throw new Error("Worker stopped");
      const { id, task } = decodeRequest(line);
      if (task.pin.cellId !== options.cellId || pending.has(id))
        throw new Error("Invalid worker route or duplicate RPC ID");
      return new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(stop, 30_000);
        pending.set(id, {
          resolve: (line) => {
            clearTimeout(timeout);
            resolve(line);
          },
          reject: (e) => {
            clearTimeout(timeout);
            reject(e);
          },
        });
        child.stdin.write(line, (error) => {
          if (error) stop();
        });
      });
    },
  };
}
export function createTemporalWorkerSupervisor(options: TemporalWorkerOptions) {
  let worker: ReturnType<typeof launch> | undefined;
  let closed = false;
  const supervisor = {
    cellId: options.cellId,
    region: options.region,
    get pid() {
      return worker?.pid;
    },
    async exchange(line: string) {
      if (closed) throw new Error("Supervisor closed");
      const {
        task: { pin },
      } = decodeRequest(line);
      const placement = options.placement.lookup(pin);
      if (!placement || pin.cellId !== options.cellId)
        throw new TemporalFailure("placement_mismatch", "Foreign worker endpoint");
      const target = {
        tenantId: pin.tenantId,
        cellId: options.cellId,
        region: options.region,
        generation: placement.generation,
      };
      const dispatch = await guardSinkCall(
        options.placement,
        pin,
        { fence: target, sink: "worker" },
        () => {
          worker ??= launch(options);
          return worker.exchange(line);
        },
      );
      if (!dispatch.ok) throw new TemporalFailure("placement_mismatch", dispatch.reason);
      return dispatch.value;
    },
    async restart() {
      if (closed) throw new Error("Supervisor closed");
      const prior = worker;
      prior?.stop();
      await prior?.closed;
      if (!closed && worker === prior) worker = launch(options);
    },
    async close() {
      closed = true;
      worker?.stop();
      await worker?.closed;
      worker = undefined;
    },
  } satisfies TemporalTransport & {
    readonly pid: number | undefined;
    restart(): Promise<void>;
    close(): Promise<void>;
  };
  return supervisor;
}
