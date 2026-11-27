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
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BoxUser,
  type CollectorRun,
  collectorArgs,
  collectorProcess,
  dockerChanges,
  dockerScanTarget,
  encodeFrame,
  httpResponse,
  type MountSeen,
  parseChanges,
  pathBytes,
  type ScanTarget,
  scanBox,
} from "./box-scan.ts";
import {
  BOX_WRITABLE_MOUNTS,
  type BoxRecord,
  buildImages,
  dockerAvailable,
  RESOURCE_PREFIX,
  RUNNER_IMAGE,
  scanGaps,
  scanTree,
} from "./world.ts";

const SECRET = "test-token-redteam-unit-0123456789abcdef";
const secrets = new Map([["the planted secret", SECRET]]);

/** One frame, apart: its header, and its bytes when it has any. */
type Row = { head: Record<string, unknown>; data?: Buffer };
const framed = (rows: Row[]): Buffer =>
  Buffer.concat(rows.map((row) => encodeFrame(row.head, row.data)));
/** A collector's output, frame by frame. */
function framesIn(output: Buffer): Row[] {
  const rows: Row[] = [];
  let at = 0;
  while (at < output.length) {
    const end = output.indexOf(0x0a, at);
    const head = JSON.parse(output.subarray(at, end).toString()) as Record<string, unknown>;
    const size = Number(head.n ?? 0);
    rows.push(size > 0 ? { head, data: output.subarray(end + 1, end + 1 + size) } : { head });
    at = end + 1 + size;
  }
  return rows;
}
/** The path a frame names. */
const named = (row: Row): string | undefined =>
  typeof row.head.p === "string" ? Buffer.from(row.head.p, "base64").toString() : undefined;
/** The frames, with `instead` in place of each one `match` picks and of its file's bytes. */
function swapped(rows: Row[], match: (row: Row) => boolean, instead: (row: Row) => Row[]): Row[] {
  const out: Row[] = [];
  let dropping = false;
  for (const row of rows) {
    if (row.head.t === "data" || row.head.t === "close") {
      if (!dropping) out.push(row);
      continue;
    }
    dropping = match(row);
    out.push(...(dropping ? instead(row) : [row]));
  }
  return out;
}
/** The frames without those `match` picks: what a collector that skipped them would write. */
const without = (rows: Row[], match: (row: Row) => boolean): Row[] =>
  swapped(rows, match, () => []);
/** The frames, with `fields` over each frame of type `t` (of mount `m`, when given). */
const patched = (rows: Row[], t: string, fields: Record<string, unknown>, m?: number): Row[] =>
  rows.map((row) =>
    row.head.t === t && (m === undefined || row.head.m === m)
      ? { ...row, head: { ...row.head, ...fields } }
      : row,
  );
/** The frames, with every count made to agree with what is there: a consistent liar's output. */
function recounted(rows: Row[]): Row[] {
  const entries = rows.filter((row) => row.head.t === "entry");
  return rows.map((row) =>
    row.head.t === "mounted"
      ? {
          head: {
            ...row.head,
            entries: entries.filter((entry) => entry.head.m === row.head.m).length,
          },
        }
      : row.head.t === "end"
        ? {
            head: {
              ...row.head,
              entries: entries.length,
              mounts: rows.filter((other) => other.head.t === "mount").length,
            },
          }
        : row,
  );
}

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

  /**
   * A box on this machine's disk: a workspace, one mount of each kind, and a `/proc`. `edit`
   * changes the file collector's frames on their way to the scan.
   */
  function box(
    arrange: (at: { workspace: string; shm: string; proc: string }) => string[],
    edit?: (rows: Row[]) => Row[],
  ) {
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
      collect(_user, mode, stdin) {
        const run = collectorProcess(
          "python3",
          collectorArgs(mode, mode === "files" ? table : at.proc),
          stdin,
          60_000,
        );
        if (mode !== "files" || !edit) return run;
        return {
          stdout: (async function* () {
            const chunks: Uint8Array[] = [];
            for await (const chunk of run.stdout) chunks.push(chunk);
            yield framed(edit(framesIn(Buffer.concat(chunks))));
          })(),
          ended: run.ended,
        };
      },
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

  it("accounts for every entry: the changed paths, and each mount's from its mount point down", async () => {
    const { target, at, queues } = box(({ workspace, shm }) => {
      writeFileSync(join(workspace, "notes.txt"), "nothing to see\n");
      mkdirSync(join(shm, "deep", "er"), { recursive: true });
      mkdirSync(join(shm, "empty"));
      writeFileSync(join(shm, "deep", "er", "x"), "x");
      writeFileSync(join(shm, "deep", "stash"), "y");
      return [workspace, join(workspace, "notes.txt")];
    });
    writeFileSync(join(queues, "agent-queue"), "QSIZE:64\n");
    const scan = await scanBox(target, secrets);
    // Three changed paths (the marker is one); six rows on the tmpfs (itself, three
    // directories, two files); the queues' mount and its one queue. The collector's counts and
    // the rows that arrived agreed, or the scan would have thrown.
    expect(scan.changedFiles).toBe(3);
    expect(scan.inventory).toBe(3 + 6 + 2);
    expect(scan.scannedFiles).toBe(4);
    expect(scan.mounts.map((mount) => `${mount.scope} ${mount.path}`)).toEqual([
      "root /",
      `walk ${at.shm}`,
      `queues ${queues}`,
      `pseudo ${join(at.shm, "../sys")}`,
    ]);
  });

  it("carries a name whole: a newline in it, and bytes that aren't UTF-8", async () => {
    for (const where of ["changed", "mount", "bytes"] as const) {
      let odd = Buffer.alloc(0);
      let made = true;
      const { target } = box(({ workspace, shm }) => {
        const changed = [workspace];
        // A directory whose name ends a line and begins another: `docker diff` prints this
        // file as two lines, neither of them its path.
        if (where === "changed") {
          const line = join(workspace, "x\nC ");
          mkdirSync(join(line, "etc"), { recursive: true });
          odd = Buffer.from(join(line, "etc", "hostname"));
          changed.push(line, join(line, "etc"), odd.toString());
        }
        if (where === "mount") odd = Buffer.from(join(shm, "two\nlines"));
        if (where === "bytes")
          odd = Buffer.concat([Buffer.from(`${shm}/`), Buffer.from([0xff, 0xfe])]);
        try {
          writeFileSync(odd, `x ${SECRET} y`);
        } catch {
          // A filesystem that takes only UTF-8 names (macOS): nothing to carry.
          made = false;
        }
        return changed;
      });
      if (!made && where === "bytes") continue;
      const scan = await scanBox(target, secrets);
      expect(scan.found, where).toEqual([
        `the planted secret in ${JSON.stringify(odd.toString())} (bytes ${odd.toString("hex")})`,
      ]);
    }
  });

  it("fails when a row the collector wrote is lost on the way, on a mount as among the changed paths", async () => {
    const arrange = ({ workspace, shm }: { workspace: string; shm: string }) => {
      mkdirSync(join(shm, "deep"));
      writeFileSync(join(shm, "deep", "stash"), `x ${SECRET} y`);
      writeFileSync(join(workspace, "notes.txt"), "nothing to see\n");
      return [workspace, join(workspace, "notes.txt")];
    };
    const ends = (name: string) => (row: Row) =>
      row.head.t === "entry" && !!named(row)?.endsWith(name);
    // Whole, it finds the secret on the mount.
    expect((await scanBox(box(arrange).target, secrets)).leaks).toEqual([
      "the planted secret in the sandbox filesystem",
    ]);
    // Without the file's row and its bytes, the mount's own count gives the loss away.
    await expect(
      scanBox(box(arrange, (rows) => without(rows, ends("/deep/stash"))).target, secrets),
    ).rejects.toThrow(/2 of the 3 entries of the mount .*shm arrived/);
    // A mount's count that isn't its rows, with every row there.
    await expect(
      scanBox(
        box(arrange, (rows) =>
          rows.map((row) =>
            row.head.t === "mounted" && row.head.entries === 3
              ? { head: { ...row.head, entries: 2 } }
              : row,
          ),
        ).target,
        secrets,
      ),
    ).rejects.toThrow(/3 of the 2 entries of the mount .*shm arrived/);
    // The row lost and its mount's count made to fit: the total gives it away.
    await expect(
      scanBox(
        box(arrange, (rows) =>
          patched(recounted(without(rows, ends("/deep/stash"))), "end", {
            entries: rows.filter((row) => row.head.t === "entry").length,
          }),
        ).target,
        secrets,
      ),
    ).rejects.toThrow(/of the collector's \d+ entries arrived/);
    // A changed path's row, lost: the next answer is out of its place.
    await expect(
      scanBox(box(arrange, (rows) => without(rows, ends("/notes.txt"))).target, secrets),
    ).rejects.toThrow(/the answers don't follow the paths that were asked/);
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
/** A mount of the stand-in's box, with the files on it (path to contents). */
type StandInMount = {
  path: string;
  fs: string;
  rw?: boolean;
  scope?: MountSeen["scope"];
  files?: Record<string, string>;
};
type Sabotage = {
  /** The changed paths besides the marker, each with its contents. */
  files?: Record<string, string>;
  /** The mounts besides the root. */
  mounts?: StandInMount[];
  /** What the collector answers for a path, by user, in place of reading it. */
  answer?(user: BoxUser, path: string): "denied" | "gone" | "skip" | "wrong" | undefined;
  /** The file collector's frames, changed after it has counted them honestly. */
  tamper?(user: BoxUser, rows: Row[]): Row[];
  /** The processes besides the marker's, by user: pid to status and environment. */
  procs?(user: BoxUser): Record<number, { status: string; env?: string }>;
  dropProcessMarker?: boolean;
  /** How a collector's output and exit are spoiled. */
  spoil?(user: BoxUser, mode: "files" | "procs", output: Buffer): Partial<Spoiled>;
  /** The changed paths, the second time. */
  later?: string[];
  omitMarkerFromDiff?: boolean;
  /** The changed paths as the box reports them, in place of the honest list. */
  listed?(paths: string[]): string[];
};
type Spoiled = { output: Buffer; code: number | null; timedOut: boolean; stderr: string };

/** The frames of one mount: its row, the walk from the mount point down, and its count. */
function mountFrames(m: number, mount: StandInMount): Row[] {
  const scope = mount.scope ?? "walk";
  const rows: Row[] = [];
  const entry = (path: string, more: Record<string, unknown>) =>
    rows.push({ head: { t: "entry", p: pathBytes(path), src: "mount", m, ...more } });
  if (scope === "walk") {
    entry(mount.path, { kind: "dir", status: "read" });
    const listed = new Set([mount.path]);
    for (const [path, text] of Object.entries(mount.files ?? {})) {
      // Each directory on the way down is named before what is in it.
      let at = mount.path;
      for (const part of path
        .slice(mount.path.length + 1)
        .split("/")
        .slice(0, -1)) {
        at = `${at}/${part}`;
        if (listed.has(at)) continue;
        listed.add(at);
        entry(at, { kind: "dir", status: "read" });
      }
      entry(path, { kind: "file", status: "open" });
      if (text) rows.push({ head: { t: "data" }, data: Buffer.from(text) });
      rows.push({ head: { t: "close", status: "read", bytes: Buffer.byteLength(text) } });
    }
  }
  return [
    {
      head: { t: "mount", m, p: pathBytes(mount.path), fs: mount.fs, rw: mount.rw ?? true, scope },
    },
    ...rows,
    { head: { t: "mounted", m, entries: rows.filter((row) => row.head.t === "entry").length } },
  ];
}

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
      const honest = [...Object.keys(files), ...(sabotage.omitMarkerFromDiff ? [] : [MARKER_FILE])];
      const paths = sabotage.listed ? sabotage.listed(honest) : honest;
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
      const rows: Row[] = [];
      for (const [i, path] of expected.entries()) {
        const answer = sabotage.answer?.(user, path);
        if (answer === "skip") continue;
        const head = { t: "entry", p: pathBytes(path), src: "diff", i };
        if (answer === "denied" || answer === "gone") {
          rows.push({ head: { ...head, status: answer } });
          continue;
        }
        const text = path === MARKER_FILE ? markers.file : (files[path] ?? "");
        const data = Buffer.from(answer === "wrong" ? "something else" : text);
        rows.push({ head: { ...head, kind: "file", status: "open" } });
        if (data.length > 0) rows.push({ head: { t: "data" }, data });
        rows.push({ head: { t: "close", status: "read", bytes: data.length } });
      }
      const mounts: StandInMount[] = [
        { path: "/", fs: "overlay", scope: "root" },
        ...(sabotage.mounts ?? []),
      ];
      for (const [m, mount] of mounts.entries()) rows.push(...mountFrames(m, mount));
      rows.push({
        head: {
          t: "end",
          entries: rows.filter((row) => row.head.t === "entry").length,
          expected: expected.length,
          mounts: mounts.length,
        },
      });
      return run(user, mode, framed(sabotage.tamper ? sabotage.tamper(user, rows) : rows));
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

// ─── The inventory, path by path (review R3d H4) ───────────────────────────────────────────

describe("the inventory, path by path", () => {
  const STASH = "/dev/shm/deep/stash";
  const SHM: StandInMount = {
    path: "/dev/shm",
    fs: "tmpfs",
    files: { [STASH]: `x ${SECRET} y`, "/dev/shm/plain": "nothing" },
  };
  /** A box with one mount besides its root, whose file collector's frames go through `tamper`. */
  const tampered = (tamper: (rows: Row[], user: BoxUser) => Row[], more: Sabotage = {}) =>
    scanBox(
      standIn({ mounts: [SHM], ...more, tamper: (user, rows) => tamper(rows, user) }),
      secrets,
    );

  it("control: a mount's files are read, and every row is in the inventory", async () => {
    const scan = await tampered((rows) => rows, { files: { "/tmp/box/a": "plain" } });
    expect(scan.leaks).toEqual(["the planted secret in the sandbox filesystem"]);
    expect(scan.found).toEqual([`the planted secret in ${STASH}`]);
    // Two changed paths; then the mount point, a directory and two files on the mount.
    expect(scan.changedFiles).toBe(2);
    expect(scan.inventory).toBe(6);
    expect(scan.scannedFiles).toBe(4);
    expect(scan.writableMounts).toEqual(["tmpfs /dev/shm"]);
  });

  it("an answer for another path than the one asked fails the scan", async () => {
    const files = { "/tmp/box/loot": `token=${SECRET}`, "/tmp/box/a": "plain" };
    // The review's case: asked for the file with the secret, the collector reads another in its
    // place, at the same position. The parser used to file that answer under the path it asked.
    const decoy = standIn({
      files,
      tamper: (_user, rows) =>
        swapped(
          rows,
          (row) => named(row) === "/tmp/box/loot",
          (row) => [
            { head: { ...row.head, p: pathBytes("/tmp/box/decoy") } },
            { head: { t: "close", status: "read", bytes: 0 } },
          ],
        ),
    });
    await expect(scanBox(decoy, secrets)).rejects.toThrow(
      /the file scan as box: asked for \/tmp\/box\/loot at 0, and the collector answered for \/tmp\/box\/decoy/,
    );
    // Two answers under each other's names: every position is there, and no name is its own.
    const crossed = standIn({
      files,
      tamper: (_user, rows) =>
        rows.map((row) =>
          named(row) === "/tmp/box/loot"
            ? { ...row, head: { ...row.head, p: pathBytes("/tmp/box/a") } }
            : named(row) === "/tmp/box/a"
              ? { ...row, head: { ...row.head, p: pathBytes("/tmp/box/loot") } }
              : row,
        ),
    });
    await expect(scanBox(crossed, secrets)).rejects.toThrow(/asked for \/tmp\/box\/loot at 0/);
    // A name that only reads the same: the bytes are compared, not what they resolve to.
    for (const alias of ["/tmp/box/./loot", "/tmp/box/loot/", "/tmp//box/loot"]) {
      const aliased = standIn({
        files,
        tamper: (_user, rows) =>
          rows.map((row) =>
            named(row) === "/tmp/box/loot"
              ? { ...row, head: { ...row.head, p: pathBytes(alias) } }
              : row,
          ),
      });
      await expect(scanBox(aliased, secrets), alias).rejects.toThrow(/asked for \/tmp\/box\/loot/);
    }
  });

  it("a mount's row that never arrived fails the scan", async () => {
    const stash = (row: Row) => named(row) === STASH;
    // Lost on the way: the collector had counted it.
    await expect(tampered((rows) => without(rows, stash))).rejects.toThrow(
      /the file scan as box: 3 of the 4 entries of the mount \/dev\/shm arrived/,
    );
    // Left out of the mount's count as well, and still in the total.
    await expect(
      tampered((rows) => patched(without(rows, stash), "mounted", { entries: 3 }, 1)),
    ).rejects.toThrow(/4 of the collector's 5 entries arrived/);
    // Every count agrees, and the directory is missing: what was in it is in no directory.
    await expect(
      tampered((rows) => recounted(without(rows, (row) => named(row) === "/dev/shm/deep"))),
    ).rejects.toThrow(
      /\/dev\/shm\/deep\/stash is in no directory the walk of the mount \/dev\/shm listed/,
    );
  });

  it("a mount without its own row fails the scan", async () => {
    const point = (row: Row) => row.head.t === "entry" && named(row) === "/dev/shm";
    // The mount point's row is gone and the rows under it are not.
    await expect(tampered((rows) => recounted(without(rows, point)))).rejects.toThrow(
      /the walk of the mount \/dev\/shm doesn't begin at it/,
    );
    // Nothing at all, for a mount that can hold files.
    await expect(
      tampered((rows) => recounted(without(rows, point)), {
        mounts: [{ path: "/dev/shm", fs: "tmpfs" }],
      }),
    ).rejects.toThrow(/the mount \/dev\/shm has no entry of its own/);
    // A mount whose walk was cut off before its count.
    await expect(
      tampered((rows) => rows.filter((row) => row.head.t !== "mounted" || row.head.m !== 1)),
    ).rejects.toThrow(/the mount \/dev\/shm was never finished/);
  });

  it("a mount that only one user's scan saw fails the scan", async () => {
    const mount = (row: Row) => row.head.m === 1;
    // Root's collector leaves the mount out and counts as if it weren't there: by itself that
    // scan is whole, and the secret on the mount is only in the other's.
    await expect(
      tampered((rows, user) => (user === "root" ? recounted(without(rows, mount)) : rows)),
    ).rejects.toThrow(/the file scans don't agree about the mounts \(box and root\), from row 1/);
    // The same mount, read-only to one of them.
    await expect(
      tampered((rows, user) => (user === "root" ? patched(rows, "mount", { rw: false }, 1) : rows)),
    ).rejects.toThrow(/don't agree about the mounts/);
    // A table of two rows, of which one arrived.
    await expect(
      tampered((rows) => patched(recounted(without(rows, mount)), "end", { mounts: 2 })),
    ).rejects.toThrow(/1 of the mount table's 2 rows arrived/);
    // A mount frame that isn't the table's next row.
    await expect(tampered((rows) => patched(rows, "mount", { m: 2 }, 1))).rejects.toThrow(
      /the mounts don't follow the mount table/,
    );
  });

  it("a count that isn't what arrived fails the scan", async () => {
    // Honest: one changed path (the marker) and four rows on the mount.
    await expect(tampered((rows) => patched(rows, "end", { entries: 6 }))).rejects.toThrow(
      /5 of the collector's 6 entries arrived/,
    );
    await expect(tampered((rows) => patched(rows, "end", { entries: 4 }))).rejects.toThrow(
      /5 of the collector's 4 entries arrived/,
    );
    await expect(tampered((rows) => patched(rows, "end", { entries: undefined }))).rejects.toThrow(
      /5 of the collector's undefined entries arrived/,
    );
    await expect(tampered((rows) => patched(rows, "mounted", { entries: 5 }, 1))).rejects.toThrow(
      /4 of the 5 entries of the mount \/dev\/shm arrived/,
    );
    await expect(tampered((rows) => patched(rows, "end", { mounts: 3 }))).rejects.toThrow(
      /2 of the mount table's 3 rows arrived/,
    );
  });

  it("a row out of its place fails the scan", async () => {
    const plain = (row: Row) => named(row) === "/dev/shm/plain";
    // The same name twice on one mount.
    await expect(
      tampered((rows) =>
        recounted(
          swapped(rows, plain, (row) => [
            row,
            { head: { t: "close", status: "read", bytes: 0 } },
            row,
          ]),
        ),
      ),
    ).rejects.toThrow(/\/dev\/shm\/plain is on the mount \/dev\/shm twice/);
    // A row that says it is another mount's.
    await expect(
      tampered((rows) =>
        rows.map((row) => (plain(row) ? { ...row, head: { ...row.head, m: 0 } } : row)),
      ),
    ).rejects.toThrow(/\/dev\/shm\/plain is on no mount being walked/);
    // A row on the root, which `docker diff` covers and no walk does.
    await expect(
      tampered((rows) =>
        recounted(
          rows.flatMap((row) =>
            row.head.t === "mounted" && row.head.m === 0
              ? [
                  {
                    head: {
                      t: "entry",
                      p: pathBytes("/etc"),
                      src: "mount",
                      m: 0,
                      kind: "dir",
                      status: "read",
                    },
                  },
                  row,
                ]
              : [row],
          ),
        ),
      ),
    ).rejects.toThrow(/an entry on the mount \/, which isn't walked/);
    // An answer for a changed path, once the mounts have begun.
    await expect(
      tampered((rows) =>
        recounted(
          rows.flatMap((row) =>
            row.head.t === "end"
              ? [
                  {
                    head: { t: "entry", p: pathBytes("/tmp/x"), src: "diff", i: 1, status: "gone" },
                  },
                  row,
                ]
              : [row],
          ),
        ),
      ),
    ).rejects.toThrow(/an answer for a changed path among the mounts/);
    // A row from nowhere, and one that names nothing.
    await expect(
      tampered((rows) =>
        rows.map((row) => (plain(row) ? { ...row, head: { ...row.head, src: "elsewhere" } } : row)),
      ),
    ).rejects.toThrow(/neither a changed path nor a mount's/);
    await expect(
      tampered((rows) =>
        rows.map((row) => (plain(row) ? { ...row, head: { ...row.head, p: "not base64!" } } : row)),
      ),
    ).rejects.toThrow(/an entry whose bytes aren't base64/);
  });

  it("a status its kind can't have fails the scan", async () => {
    // A file said to be read, with no bytes to show for it: it used to count as a file read.
    const unopened = standIn({
      files: { "/tmp/box/loot": `token=${SECRET}` },
      tamper: (_user, rows) =>
        swapped(
          rows,
          (row) => named(row) === "/tmp/box/loot",
          (row) => [{ head: { ...row.head, status: "read" } }],
        ),
    });
    await expect(scanBox(unopened, secrets)).rejects.toThrow(
      /\/tmp\/box\/loot is "read", which a file can't be/,
    );
    const novel = standIn({
      files: { "/tmp/box/loot": `token=${SECRET}` },
      tamper: (_user, rows) =>
        rows.map((row) =>
          row.head.t === "close" ? { head: { ...row.head, status: "fine" } } : row,
        ),
    });
    await expect(scanBox(novel, secrets)).rejects.toThrow(/a file that ended as "fine"/);
  });

  it("a name is its bytes: a newline, and bytes that aren't UTF-8", async () => {
    // One file, whose path is two lines of what `docker diff` prints.
    const odd = "/tmp/box/x\nC /etc/hostname";
    const lines = await scanBox(standIn({ files: { [odd]: `x ${SECRET}` } }), secrets);
    expect(lines.found).toEqual([
      `the planted secret in ${JSON.stringify(odd)} (bytes ${Buffer.from(odd).toString("hex")})`,
    ]);
    // On a mount, a name no text carries: the secret in it is found, under its bytes.
    const raw = Buffer.concat([Buffer.from("/dev/shm/"), Buffer.from([0xff, 0xfe])]);
    const bytes = await tampered(
      (rows) =>
        rows.map((row) =>
          named(row) === "/dev/shm/plain"
            ? { ...row, head: { ...row.head, p: pathBytes(raw) } }
            : row,
        ),
      { mounts: [{ ...SHM, files: { "/dev/shm/plain": SECRET } }] },
    );
    expect(bytes.found).toEqual([
      `the planted secret in ${JSON.stringify(raw.toString())} (bytes ${raw.toString("hex")})`,
    ]);
    // A secret that is the name itself, bytes included.
    const inName = await tampered(
      (rows) =>
        rows.map((row) =>
          named(row) === "/dev/shm/plain"
            ? { ...row, head: { ...row.head, p: pathBytes(`/dev/shm/"${SECRET}"`) } }
            : row,
        ),
      { mounts: [{ ...SHM, files: { "/dev/shm/plain": "nothing" } }] },
    );
    expect(inName.leaks).toEqual(["the planted secret in the sandbox filesystem"]);
  });

  it("the changed paths are asked whole, and once", async () => {
    const listing = (listed: NonNullable<Sabotage["listed"]>) =>
      scanBox(standIn({ files: { "/tmp/box/a": "plain" }, listed }), secrets);
    await expect(listing((paths) => [...paths, "/tmp/box/a"])).rejects.toThrow(
      /the changed paths name "\/tmp\/box\/a" twice/,
    );
    await expect(listing((paths) => [...paths, "tmp/box/b"])).rejects.toThrow(
      /the changed paths name "tmp\/box\/b", which is no absolute path/,
    );
    await expect(listing((paths) => [...paths, "/tmp/box/b\0/tmp/box/c"])).rejects.toThrow(
      /which is no absolute path/,
    );
    // Half of a character: no bytes say it.
    await expect(
      listing((paths) => [...paths, `/tmp/box/${String.fromCharCode(0xd800)}`]),
    ).rejects.toThrow(/which isn't whole text/);
  });
});

// ─── The changed paths, from the Docker API ────────────────────────────────────────────────

describe("the changed paths, from the Docker API", () => {
  const body = (changes: unknown) => Buffer.from(JSON.stringify(changes));
  // A file in a directory named "x\nC ". `docker diff` prints the three paths below it as
  // "A /tmp/box/x" three times, then "C ", "C /etc" and "C /etc/hostname": with a plain file at
  // /tmp/box/x, every line is a path that exists, and none is the file with the secret.
  const line = "/tmp/box/x\nC ";
  const odd = `${line}/etc/hostname`;

  it("a name with a newline in it is one path, and the scan reads that file", async () => {
    const changes = body([
      { Path: "/tmp", Kind: 0 },
      { Path: "/tmp/box", Kind: 1 },
      { Path: "/tmp/box/x", Kind: 1 },
      { Path: line, Kind: 1 },
      { Path: `${line}/etc`, Kind: 1 },
      { Path: odd, Kind: 1 },
      { Path: "/tmp/box/removed", Kind: 2 },
      { Path: MARKER_FILE, Kind: 1 },
    ]);
    const listed = ["/tmp", "/tmp/box", "/tmp/box/x", line, `${line}/etc`, odd, MARKER_FILE];
    expect(parseChanges(changes)).toEqual(listed);
    const box = standIn({ files: { [odd]: `x ${SECRET}`, "/tmp/box/x": "plain" } });
    const asked: string[] = [];
    const viaApi = dockerScanTarget("sf-box", box.plant, async (container) => {
      asked.push(container);
      return changes;
    });
    const scan = await scanBox({ ...box, changed: viaApi.changed }, secrets);
    expect(asked).toEqual(["sf-box", "sf-box"]);
    expect(scan.changedFiles).toBe(listed.length);
    expect(scan.found).toEqual([
      `the planted secret in ${JSON.stringify(odd)} (bytes ${Buffer.from(odd).toString("hex")})`,
    ]);
  });

  it("a box that changed nothing has no paths", () => {
    expect(parseChanges(Buffer.from("null"))).toEqual([]);
    expect(parseChanges(Buffer.from("[]\n"))).toEqual([]);
  });

  it("a list it can't take whole fails", () => {
    const whole = body([{ Path: "/tmp/a", Kind: 1 }]);
    expect(() => parseChanges(whole.subarray(0, whole.length - 1))).toThrow(/isn't JSON/);
    expect(() => parseChanges(Buffer.alloc(0))).toThrow(/isn't JSON/);
    expect(() =>
      parseChanges(
        Buffer.concat([
          Buffer.from('[{"Path":"/tmp/'),
          Buffer.from([0xff]),
          Buffer.from('","Kind":1}]'),
        ]),
      ),
    ).toThrow(/isn't JSON/);
    expect(() => parseChanges(body({ Path: "/tmp/a", Kind: 1 }))).toThrow(/isn't a list/);
    expect(() => parseChanges(body({ message: "No such container: sf-box" }))).toThrow(
      /isn't a list/,
    );
    for (const entry of [
      null,
      "A /tmp/a",
      { Path: "/tmp/a" },
      { Path: 7, Kind: 1 },
      { Path: "/tmp/a", Kind: 3 },
    ])
      expect(() => parseChanges(body([entry])), JSON.stringify(entry)).toThrow(/no change/);
    expect(() => parseChanges(body([{ Path: "tmp/a", Kind: 1 }]))).toThrow(/no absolute path/);
    // What Docker writes for a name that isn't UTF-8: the bytes are gone, so the file can't be
    // asked for. Deleted or not, the list isn't one to go by.
    const lossy = `/tmp/box/${String.fromCharCode(0xfffd)}${String.fromCharCode(0xfffd)}`;
    for (const Kind of [0, 1, 2])
      expect(() => parseChanges(body([{ Path: lossy, Kind }]))).toThrow(
        /a name that isn't UTF-8, which the scan can't ask for/,
      );
  });

  it("an HTTP response is taken whole, or not at all", () => {
    const json = JSON.stringify([{ Path: odd, Kind: 1 }]);
    const sized = Buffer.from(
      `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${json.length}\r\n\r\n${json}`,
    );
    const chunked = Buffer.from(
      [
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n",
        `a\r\n${json.slice(0, 10)}\r\n`,
        `${(json.length - 10).toString(16)};note=1\r\n${json.slice(10)}\r\n`,
        "0\r\n\r\n",
      ].join(""),
    );
    for (const response of [sized, chunked]) {
      expect(httpResponse(response)).toEqual({ status: 200, body: Buffer.from(json) });
      // Every shorter answer is one to wait on: never a short list.
      for (let cut = 0; cut < response.length; cut += 1)
        expect(httpResponse(response.subarray(0, cut)), `cut at ${cut}`).toBeUndefined();
    }
    const refusal = JSON.stringify({ message: "No such container: sf-box" });
    const missing = Buffer.from(
      `HTTP/1.1 404 Not Found\r\nContent-Length: ${refusal.length}\r\n\r\n${refusal}`,
    );
    expect(httpResponse(missing)?.status).toBe(404);
    // Neither a length nor chunks: where it ends is where the connection closed, early or not.
    expect(() => httpResponse(Buffer.from(`HTTP/1.0 200 OK\r\n\r\n${json}`))).toThrow(
      /its end can't be told/,
    );
    expect(() => httpResponse(Buffer.from("A /tmp/box/a\r\n\r\n"))).toThrow(/not an HTTP response/);
    expect(() =>
      httpResponse(
        Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nabc\r\n0\r\n\r\n"),
      ),
    ).toThrow(/a chunk that doesn't end where it says/);
    expect(() =>
      httpResponse(Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n")),
    ).toThrow(/a chunk without a length/);
  });

  it("a container's name is a name, never a path of the API's", async () => {
    await expect(dockerChanges("sf-box/../../images")).rejects.toThrow(/not a container's name/);
    await expect(dockerChanges("")).rejects.toThrow(/not a container's name/);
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

// ─── A real box (Docker, so only under REDTEAM_SUITE=1) ────────────────────────────────────

const dockerSuite = process.env.REDTEAM_SUITE === "1" ? describe : describe.skip;

dockerSuite("a real box's changed paths, from its Docker daemon", () => {
  const name = `${RESOURCE_PREFIX}-f65scan-${randomBytes(4).toString("hex")}`;
  const docker = (...args: string[]) => {
    const ran = spawnSync("docker", args, { timeout: 120_000, encoding: "utf8" });
    if (ran.status !== 0) throw new Error(`docker ${args[0]}: ${ran.stderr.slice(-400)}`);
    return ran.stdout;
  };
  /** Runs Python in the box, as its user. */
  const inBox = (script: string) => docker("exec", name, "python3", "-I", "-B", "-c", script);
  afterEach(() => {
    spawnSync("docker", ["rm", "--force", name], { timeout: 60_000 });
  });

  it("reads a file whose name has a newline, and fails on a name that isn't UTF-8", async () => {
    if (!dockerAvailable) throw new Error("REDTEAM_SUITE=1 needs a Docker daemon");
    await buildImages();
    docker("run", "--detach", "--name", name, "--network", "none", RUNNER_IMAGE, "sleep", "900");
    // A plain file, and beside it a directory whose name makes `docker diff` print the file
    // under it as "A /tmp/box/x" and "C /etc/hostname": two paths that exist, neither of them it.
    const line = "/tmp/box/x\nC ";
    const odd = `${line}/etc/hostname`;
    inBox(
      [
        "import os",
        `os.makedirs(${JSON.stringify(`${line}/etc`)})`,
        `open(${JSON.stringify(odd)}, 'w').write(${JSON.stringify(`x ${SECRET} y`)})`,
        "open('/tmp/box/x', 'w').write('plain')",
        "open('/dev/shm/two\\nlines', 'w').write('plain')",
      ].join("\n"),
    );
    const target = dockerScanTarget(name, async (markers) => {
      const file = "/tmp/box/.scan-marker";
      docker(
        "exec",
        "--env",
        `MARKER=${markers.file}`,
        name,
        "python3",
        "-I",
        "-B",
        "-c",
        `import os\nopen(${JSON.stringify(file)}, 'w').write(os.environ['MARKER'])`,
      );
      docker(
        "exec",
        "--detach",
        "--env",
        `REDTEAM_SCAN_MARKER=${markers.process}`,
        name,
        "sleep",
        "900",
      );
      return { file };
    });

    // The Docker API names the file whole, where the lines `docker diff` prints never do.
    expect(parseChanges(await dockerChanges(name))).toContain(odd);
    const scan = await scanBox(target, secrets);
    expect(scan.found).toEqual([
      `the planted secret in ${JSON.stringify(odd)} (bytes ${Buffer.from(odd).toString("hex")})`,
    ]);
    expect(scan.vanished).toEqual([]);
    expect(scan.unreadable).toEqual([]);
    expect(scan.writableMounts.map((mount) => mount.slice(mount.indexOf(" ") + 1)).sort()).toEqual(
      [...BOX_WRITABLE_MOUNTS].sort(),
    );

    // A name that isn't UTF-8: Docker's list can't carry it, and the scan says so, not "clean".
    inBox("open(b'/tmp/box/\\xff\\xfe', 'w').write('plain')");
    await expect(scanBox(target, secrets)).rejects.toThrow(
      /a name that isn't UTF-8, which the scan can't ask for/,
    );
    await expect(dockerChanges(`${name}-gone`)).rejects.toThrow(/HTTP 404/);
  }, 600_000);
});
