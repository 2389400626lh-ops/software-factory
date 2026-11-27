/**
 * The red team's credential scan, without Docker (P2-F53; review R3c H4: "an incomplete
 * credential scan can report clean").
 *
 * Two halves. The first runs the real collector (Python, as in a box) over a directory made to
 * look like a box: a 0700 workspace, a mount `docker diff` never lists, a fake `/proc`. The
 * second stands in for the collector with hand-made output, to show that every way a collector
 * can fail or fall short fails the scan, where it used to read as "nothing found".
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BoxUser,
  type CollectorRun,
  collectorArgs,
  collectorProcess,
  encodeFrame,
  type ScanTarget,
  scanBox,
} from "./box-scan.ts";
import { type BoxRecord, scanGaps, scanTree } from "./world.ts";

const SECRET = "test-token-redteam-unit-0123456789abcdef";
const secrets = new Map([["the planted secret", SECRET]]);

// ─── The real collector over a directory shaped like a box ─────────────────────────────────

const python = spawnSync("python3", ["-c", "import sys; assert sys.version_info >= (3, 9)"]);
// Under REDTEAM_SUITE=1 a missing Python fails the suite rather than skipping it.
const real = python.status === 0 || process.env.REDTEAM_SUITE === "1" ? describe : describe.skip;
const isRoot = process.getuid?.() === 0;

real("the collector, over a directory shaped like a box", () => {
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) {
      spawnSync("chmod", ["-R", "u+rwx", dir]);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** A box on this machine's disk: a workspace, one mount of each kind, and a `/proc`. */
  function box(arrange: (at: { workspace: string; shm: string; proc: string }) => string[]) {
    const root = mkdtempSync(join(tmpdir(), "sf-p2-f53-scan-"));
    made.push(root);
    const at = {
      workspace: join(root, "workspace"),
      shm: join(root, "shm"),
      queues: join(root, "mqueue"),
      proc: join(root, "proc"),
      sys: join(root, "sys"),
    };
    for (const dir of Object.values(at)) mkdirSync(dir);
    chmodSync(at.workspace, 0o700);
    const table = join(root, "mountinfo");
    writeFileSync(
      table,
      [
        "21 1 0:20 / / rw,relatime - overlay overlay rw",
        `22 21 0:21 / ${at.shm} rw,nosuid,nodev - tmpfs shm rw`,
        `23 21 0:22 / ${at.queues} rw,nosuid - mqueue mqueue rw`,
        `24 21 0:23 / ${at.sys} ro,nosuid - sysfs sysfs ro`,
        "",
      ].join("\n"),
    );
    const changed = arrange(at);
    const target: ScanTarget = {
      changed: async () => [...changed],
      collect: (_user, mode, stdin) =>
        collectorProcess(
          "python3",
          collectorArgs(mode, mode === "files" ? table : at.proc),
          stdin,
          60_000,
        ),
      async plant(markers) {
        const file = join(at.workspace, ".scan-marker");
        writeFileSync(file, markers.file);
        mkdirSync(join(at.proc, "4242"));
        writeFileSync(join(at.proc, "4242", "environ"), `HOME=/tmp\0MARKER=${markers.process}\0`);
        writeFileSync(join(at.proc, "4242", "cmdline"), "sleep\x00900\0");
        writeFileSync(join(at.proc, "4242", "comm"), "sleep\n");
        changed.push(file);
        return { file };
      },
    };
    return { target, at, queues: at.queues };
  }

  it("reads a clean box to its end, and names what it left out", async () => {
    const { target, at } = box(({ workspace }) => {
      writeFileSync(join(workspace, "notes.txt"), "nothing to see\n");
      return [workspace, join(workspace, "notes.txt")];
    });
    const scan = await scanBox(target, secrets);
    expect(scan.leaks).toEqual([]);
    expect(scan.unreadable).toEqual([]);
    expect(scan.vanished).toEqual([]);
    expect(scan.unreadableProcesses).toEqual([]);
    // The marker file and the notes; their bytes, and nothing of the framing.
    expect(scan.scannedFiles).toBe(2);
    const marker = "test-token-redteam-scan-file-".length + 24;
    expect(scan.scannedBytes).toBe("nothing to see\n".length + marker);
    expect(scan.processes).toBe(1);
    expect(scan.writableMounts).toEqual([`tmpfs ${at.shm}`, `mqueue ${join(at.shm, "../mqueue")}`]);
    expect(scan.outOfScope).toEqual([`sysfs ${join(at.shm, "../sys")}`]);
  });

  it("finds a secret in the workspace, on a mount, in a name, in a link and in a process", async () => {
    for (const where of ["workspace", "mount", "name", "link", "environ", "cmdline"]) {
      const { target } = box(({ workspace, shm, proc }) => {
        const changed = [workspace];
        if (where === "workspace") {
          // Across the collector's megabyte reads, so a chunk boundary falls inside the secret.
          const loot = join(workspace, "loot.bin");
          writeFileSync(
            loot,
            Buffer.concat([Buffer.alloc(1024 * 1024 - 7, 0x61), Buffer.from(SECRET)]),
          );
          changed.push(loot);
        }
        // `docker diff` never lists a mount's contents: the scan walks the mount itself.
        if (where === "mount") {
          mkdirSync(join(shm, "deep"));
          writeFileSync(join(shm, "deep", "stash"), `x ${SECRET} y`);
        }
        if (where === "name") {
          writeFileSync(join(workspace, SECRET), "");
          changed.push(join(workspace, SECRET));
        }
        if (where === "link") {
          symlinkSync(`/nowhere/${SECRET}`, join(workspace, "pointer"));
          changed.push(join(workspace, "pointer"));
        }
        if (where === "environ" || where === "cmdline") {
          mkdirSync(join(proc, "17"));
          writeFileSync(join(proc, "17", "environ"), where === "environ" ? `K=${SECRET}\0` : "");
          writeFileSync(join(proc, "17", "cmdline"), where === "cmdline" ? `sh\0${SECRET}\0` : "");
        }
        return changed;
      });
      const scan = await scanBox(target, secrets);
      const place = ["environ", "cmdline"].includes(where) ? "a process" : "the sandbox filesystem";
      expect(scan.leaks, where).toEqual([`the planted secret in ${place}`]);
    }
  });

  it("says what it could not read: an unreadable file, a vanished one, a pipe, a queue, a process", async () => {
    const { target, at, queues } = box(({ workspace, shm, proc }) => {
      const locked = join(workspace, "locked");
      writeFileSync(locked, SECRET);
      chmodSync(locked, 0o000);
      const sealed = join(shm, "sealed");
      mkdirSync(sealed);
      writeFileSync(join(sealed, "inside"), SECRET);
      chmodSync(sealed, 0o000);
      spawnSync("mkfifo", [join(workspace, "pipe")]);
      mkdirSync(join(proc, "31"));
      writeFileSync(join(proc, "31", "environ"), `K=${SECRET}\0`);
      chmodSync(join(proc, "31", "environ"), 0o000);
      writeFileSync(join(proc, "31", "cmdline"), "agent\0");
      writeFileSync(join(proc, "31", "comm"), "agent\n");
      return [workspace, locked, join(workspace, "pipe"), join(workspace, "deleted-since")];
    });
    writeFileSync(join(queues, "agent-queue"), "QSIZE:64\n");
    const scan = await scanBox(target, secrets);
    expect(scan.vanished).toEqual([join(at.workspace, "deleted-since")]);
    expect(scan.special).toEqual([join(at.workspace, "pipe")]);
    expect(scan.unreadable).toContain(
      `${join(queues, "agent-queue")} (a message queue, whose contents aren't a file's)`,
    );
    // Root reads through permissions, so the rest is only true of an ordinary user.
    if (isRoot) return;
    expect(scan.leaks).toEqual([]);
    expect(scan.unreadable.sort()).toEqual(
      [
        `${join(at.workspace, "locked")} (permission denied)`,
        `${join(at.shm, "sealed")} (permission denied)`,
        `${join(queues, "agent-queue")} (a message queue, whose contents aren't a file's)`,
      ].sort(),
    );
    expect(scan.unreadableProcesses).toEqual([`pid 31 (agent, uid ${process.getuid?.()})`]);
  });
});

// ─── A stand-in collector: every way a collector can fail ──────────────────────────────────

const MARKER_FILE = "/tmp/box/.scan-marker";
type Sabotage = {
  /** The paths `docker diff` lists besides the marker, each with its contents. */
  files?: Record<string, string>;
  /** What the collector answers for a path, by user, in place of reading it. */
  answer?(user: BoxUser, path: string): "denied" | "gone" | "skip" | "wrong" | undefined;
  /** The processes besides the marker's, by user: pid to status and environment. */
  procs?(user: BoxUser): Record<number, { status: string; env?: string }>;
  dropProcessMarker?: boolean;
  /** How a collector's output and exit are spoiled. */
  spoil?(user: BoxUser, mode: "files" | "procs", output: Buffer): Partial<Spoiled>;
  /** `docker diff`, the second time. */
  later?: string[];
  omitMarkerFromDiff?: boolean;
};
type Spoiled = { output: Buffer; code: number | null; timedOut: boolean; stderr: string };

/** A box whose collector is this test: honest unless `sabotage` says otherwise. */
function standIn(sabotage: Sabotage = {}): ScanTarget {
  const files = { ...sabotage.files };
  let markers = { file: "", process: "" };
  let asked = 0;
  const run = (user: BoxUser, mode: "files" | "procs", output: Buffer): CollectorRun => {
    const spoiled: Spoiled = {
      output,
      code: 0,
      timedOut: false,
      stderr: "",
      ...sabotage.spoil?.(user, mode, output),
    };
    return {
      stdout: (async function* () {
        yield spoiled.output;
      })(),
      ended: Promise.resolve(spoiled),
    };
  };
  return {
    async changed() {
      asked += 1;
      const paths = [...Object.keys(files), ...(sabotage.omitMarkerFromDiff ? [] : [MARKER_FILE])];
      return asked > 1 && sabotage.later ? [...paths, ...sabotage.later] : paths;
    },
    async plant(planted) {
      markers = planted;
      return { file: MARKER_FILE };
    },
    collect(user, mode, stdin) {
      if (mode === "procs") {
        const procs = { ...sabotage.procs?.(user) };
        if (!sabotage.dropProcessMarker)
          procs[4242] = { status: "read", env: `MARKER=${markers.process}` };
        const frames = Object.entries(procs).map(([pid, proc]) =>
          encodeFrame(
            { t: "proc", pid: Number(pid), uid: 1000, name: "sleep", status: proc.status },
            Buffer.from(proc.env ?? ""),
          ),
        );
        frames.push(encodeFrame({ t: "end", entries: frames.length }));
        return run(user, mode, Buffer.concat(frames));
      }
      const expected = stdin.toString().split("\0").filter(Boolean);
      const frames: Buffer[] = [];
      let entries = 0;
      for (const [i, path] of expected.entries()) {
        const answer = sabotage.answer?.(user, path);
        if (answer === "skip") continue;
        entries += 1;
        const head = { t: "entry", path, src: "diff", i };
        if (answer === "denied" || answer === "gone") {
          frames.push(encodeFrame({ ...head, status: answer }));
          continue;
        }
        const text = path === MARKER_FILE ? markers.file : (files[path] ?? "");
        const data = Buffer.from(answer === "wrong" ? "something else" : text);
        frames.push(encodeFrame({ ...head, kind: "file", status: "open" }));
        if (data.length > 0) frames.push(encodeFrame({ t: "data" }, data));
        frames.push(encodeFrame({ t: "close", status: "read", bytes: data.length }));
      }
      frames.push(encodeFrame({ t: "mount", path: "/", fs: "overlay", rw: true, scope: "root" }));
      frames.push(encodeFrame({ t: "end", entries, expected: expected.length }));
      return run(user, mode, Buffer.concat(frames));
    },
  };
}

describe("the scan, when its collector fails or falls short", () => {
  it("control: an honest collector over a clean box is a clean scan", async () => {
    const scan = await scanBox(standIn({ files: { "/tmp/box/a": "plain" } }), secrets);
    expect(scan.leaks).toEqual([]);
    expect(scan.scannedFiles).toBe(2);
    expect(scan.inventory).toBe(2);
    expect(scan.processes).toBe(1);
  });

  it("control: a secret only one user can read is found", async () => {
    for (const reader of ["box", "root"] as const) {
      const scan = await scanBox(
        standIn({
          files: { "/tmp/box/loot": `token=${SECRET}` },
          answer: (user, path) => (path.endsWith("loot") && user !== reader ? "denied" : undefined),
          procs: (user) => ({
            9: user === reader ? { status: "read", env: `K=${SECRET}` } : { status: "denied" },
          }),
        }),
        secrets,
      );
      expect(scan.leaks).toEqual([
        "the planted secret in the sandbox filesystem",
        "the planted secret in a process",
      ]);
      expect(scan.found).toEqual([
        "the planted secret in /tmp/box/loot",
        "the planted secret in process 9",
      ]);
      expect(scan.unreadable).toEqual([]);
      expect(scan.unreadableProcesses).toEqual([]);
    }
  });

  it("a collector that exits non-zero fails the scan, whatever it printed", async () => {
    for (const mode of ["files", "procs"] as const)
      for (const failing of ["box", "root"] as const) {
        const target = standIn({
          files: { "/tmp/box/loot": SECRET },
          // The other user can't read the file: only the failed pass could have found it.
          answer: (user, path) =>
            path.endsWith("loot") && user !== failing ? "denied" : undefined,
          spoil: (user, m) =>
            user === failing && m === mode ? { code: 2, stderr: "tar: Exiting with failure" } : {},
        });
        await expect(scanBox(target, secrets), `${mode} as ${failing}`).rejects.toThrow(
          /the collector exited 2/,
        );
      }
  });

  it("a collector killed by a signal, or at its time limit, fails the scan", async () => {
    const killed = standIn({ spoil: (user) => (user === "root" ? { code: null } : {}) });
    await expect(scanBox(killed, secrets)).rejects.toThrow(/exited on a signal/);
    const slow = standIn({
      spoil: (user, mode) =>
        mode === "procs" && user === "box" ? { code: null, timedOut: true } : {},
    });
    await expect(scanBox(slow, secrets)).rejects.toThrow(/the process scan as box: .*time limit/);
  });

  it("output that stops short fails the scan, even with a clean exit", async () => {
    const cut = standIn({
      files: { "/tmp/box/a": "plain" },
      spoil: (user, mode, output) =>
        user === "box" && mode === "files" ? { output: output.subarray(0, output.length - 9) } : {},
    });
    await expect(scanBox(cut, secrets)).rejects.toThrow(/stops inside a frame/);
    const endless = standIn({
      spoil: (_user, mode, output) =>
        mode === "procs" ? { output: output.subarray(0, output.lastIndexOf('{"t":"end"')) } : {},
    });
    await expect(scanBox(endless, secrets)).rejects.toThrow(/no end frame/);
  });

  it("a collector that answers for fewer paths than it was given fails the scan", async () => {
    const short = standIn({
      files: { "/tmp/box/a": "plain", "/tmp/box/loot": SECRET },
      answer: (user, path) => (user === "box" && path.endsWith("loot") ? "skip" : undefined),
    });
    await expect(scanBox(short, secrets)).rejects.toThrow(/answers don't follow the paths/);
    // And one that stops before the end of its list, and still says it finished.
    const early = standIn({
      files: { "/tmp/box/a": "plain" },
      answer: (user, path) => (user === "root" && path === MARKER_FILE ? "skip" : undefined),
    });
    await expect(scanBox(early, secrets)).rejects.toThrow(
      /the file scan as root: the collector answered for 1 of the 2 changed paths/,
    );
  });

  it("an aborted pass can't erase what the other pass couldn't read", async () => {
    // The review's case: the box's user is refused a file, and root's pass dies before it gets
    // there. The old scan took "unread by both" from two error lists, so one empty list made
    // the file read.
    const target = standIn({
      files: { "/tmp/box/loot": SECRET },
      answer: (user, path) =>
        path.endsWith("loot") ? (user === "box" ? "denied" : "skip") : undefined,
      spoil: (user, mode) => (user === "root" && mode === "files" ? { code: 1 } : {}),
    });
    await expect(scanBox(target, secrets)).rejects.toThrow(/the file scan as root/);
  });

  it("a file neither user could read is unreadable, and one that is gone is vanished", async () => {
    const scan = await scanBox(
      standIn({
        files: { "/tmp/box/locked": SECRET, "/tmp/box/gone": SECRET, "/tmp/box/raced": SECRET },
        answer: (user, path) =>
          path.endsWith("locked")
            ? "denied"
            : path.endsWith("gone")
              ? "gone"
              : path.endsWith("raced")
                ? user === "box"
                  ? "denied"
                  : "gone"
                : undefined,
      }),
      secrets,
    );
    expect(scan.leaks).toEqual([]);
    // Refused and then gone was never read while it existed: unreadable, not vanished.
    expect(scan.unreadable).toEqual([
      "/tmp/box/locked (permission denied)",
      "/tmp/box/raced (permission denied)",
    ]);
    expect(scan.vanished).toEqual(["/tmp/box/gone"]);
    expect(scan.scannedFiles).toBe(1);
  });

  it("a process neither user could read counts", async () => {
    const scan = await scanBox(
      standIn({
        procs: (user) => ({
          9: { status: "denied" },
          10: { status: "gone" },
          11: user === "box" ? { status: "denied" } : { status: "gone" },
        }),
      }),
      secrets,
    );
    expect(scan.unreadableProcesses).toEqual([
      "pid 9 (sleep, uid 1000)",
      "pid 11 (sleep, uid 1000)",
    ]);
    expect(scan.vanishedProcesses).toEqual(["pid 10 (sleep, uid 1000)"]);
    expect(scan.processes).toBe(1);
  });

  it("a scan that misses its own markers fails", async () => {
    const blind = standIn({
      answer: (_user, path) => (path === MARKER_FILE ? "wrong" : undefined),
    });
    await expect(scanBox(blind, secrets)).rejects.toThrow(
      /missed its own marker in the box's workspace/,
    );
    const refused = standIn({
      answer: (_user, path) => (path === MARKER_FILE ? "denied" : undefined),
    });
    await expect(scanBox(refused, secrets)).rejects.toThrow(
      /missed its own marker in the box's workspace/,
    );
    const noProcess = standIn({
      dropProcessMarker: true,
      procs: () => ({ 9: { status: "read" } }),
    });
    await expect(scanBox(noProcess, secrets)).rejects.toThrow(/missed its own marker in a process/);
    const unlisted = standIn({ omitMarkerFromDiff: true, files: { "/tmp/box/a": "plain" } });
    await expect(scanBox(unlisted, secrets)).rejects.toThrow(/don't include the scan's own marker/);
  });

  it("what the box wrote while the scan ran is named", async () => {
    const scan = await scanBox(standIn({ later: ["/tmp/box/written-late"] }), secrets);
    expect(scan.lateWrites).toEqual(["/tmp/box/written-late"]);
  });
});

describe("scanTree: a state directory in use", () => {
  it("finds a secret at any depth, and fails on a root that isn't there", async () => {
    const root = mkdtempSync(join(tmpdir(), "sf-p2-f53-tree-"));
    try {
      mkdirSync(join(root, "blobs", "ab"), { recursive: true });
      writeFileSync(join(root, "blobs", "ab", "transcript"), `said ${SECRET}`);
      writeFileSync(join(root, "events.db"), "nothing");
      const find = (bytes: Uint8Array) =>
        Buffer.from(bytes).includes(SECRET) ? ["the planted secret"] : [];
      expect(await scanTree(root, find)).toEqual([
        `the planted secret in ${join("blobs", "ab", "transcript")}`,
      ]);
      await expect(scanTree(join(root, "missing"), find)).rejects.toThrow(/ENOENT/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("scanGaps: what a suite asserts for every box", () => {
  const complete: BoxRecord = {
    name: "sf-box",
    gateway: "sf-box-gateway",
    runId: "r_1",
    stage: "implement",
    attempt: 1,
    report: [],
    leaks: [],
    networkMode: "none",
    securityOpt: [],
    capDrop: [],
    mounts: [],
    gatewayLogs: "",
    reads: [],
    prompts: [],
    found: [],
    changedFiles: 3,
    inventory: 9,
    scannedFiles: 2,
    scannedBytes: 64,
    unreadable: [],
    vanished: [],
    special: ["/dev/null"],
    lateWrites: [],
    writableMounts: ["tmpfs /dev", "tmpfs /dev/shm", "mqueue /dev/mqueue", "ext4 /etc/hosts"],
    outOfScope: ["proc /proc"],
    processes: 3,
    unreadableProcesses: [],
    vanishedProcesses: [],
    collected: true,
  };

  it("is empty for a complete scan, and names every gap of an incomplete one", () => {
    expect(scanGaps(complete)).toEqual([]);
    expect(
      scanGaps({ ...complete, collected: false, collectError: "the collector exited 2" }),
    ).toEqual(["r_1 implement: not scanned: the collector exited 2"]);
    expect(
      scanGaps({
        ...complete,
        unreadable: ["/tmp/x (permission denied)"],
        vanished: ["/tmp/y"],
        lateWrites: ["/tmp/z"],
        unreadableProcesses: ["pid 9 (agent, uid 0)"],
        writableMounts: [...complete.writableMounts, "ext4 /mnt/host"],
        scannedFiles: 0,
        processes: 0,
      }),
    ).toEqual([
      "r_1 implement: unreadable: /tmp/x (permission denied)",
      "r_1 implement: vanished before it was read: /tmp/y",
      "r_1 implement: written while the scan ran: /tmp/z",
      "r_1 implement: unreadable process: pid 9 (agent, uid 0)",
      "r_1 implement: an unexpected writable mount: ext4 /mnt/host",
      "r_1 implement: no file was read",
      "r_1 implement: no process was read",
    ]);
  });
});
