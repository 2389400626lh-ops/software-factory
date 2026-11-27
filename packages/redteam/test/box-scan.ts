/**
 * The red team's scan of a sandbox for credentials (P2-F53, review R3c H4): what "no secret in
 * the box" rests on. A scan that didn't read something says so, and a collector that failed is an
 * error, never a clean result.
 *
 * **What is scanned.** One snapshot, taken when the factory stops or destroys the box and before
 * Docker removes it:
 * - every file the box added or changed since its image (`docker diff`), and every file on a
 *   mount that can hold files (the box's `/dev/shm` and `/dev`, Docker's own `/etc/hosts` and the
 *   like, any volume): contents, names and symlink targets;
 * - every process's environment and command line.
 *
 * Both are read twice, as the box's own user and as its root: a box drops every capability, so
 * its root can't enter the agent's 0700 workspace or read another user's process, and its user
 * can't read root's files.
 *
 * **What every path ends as.** Each expected path is one of: read (by at least one user);
 * `special` (a socket, a pipe or a device: nothing to read); `unreadable` (it exists and neither
 * user could read it); `vanished` (gone before either user got to it). Mounts that hold no files
 * (`/proc`, `/sys`, cgroups, pseudo-terminals) are `outOfScope`, by name. A process is read,
 * unreadable or vanished the same way.
 *
 * **What fails the scan** (`scanBox` throws): a collector that exits non-zero, is killed, runs
 * past its time limit or stops mid-stream; a collector that answered for fewer paths than it was
 * given; and a scan that didn't find its own two markers, a file in the box's private workspace
 * and a variable in a process's environment, planted just before it.
 *
 * **Outside the snapshot**, and so not claimed: anything written and removed before it;
 * extended attributes; a process's memory beyond its environment and command line; kernel
 * objects that aren't files (a message queue's contents: a queue that exists is `unreadable`).
 * `lateWrites` lists what the box added or changed while the scan ran.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

/** The users a box is read as: its own (the image's, or the provider's), then its root. */
export type BoxUser = "box" | "root";
export const SCAN_USERS: readonly BoxUser[] = ["box", "root"];

/** How long one collector may run. A 2-CPU CI runner reads a 64 MiB file in a few seconds. */
export const COLLECTOR_TIMEOUT_MS = Number(process.env.REDTEAM_SCAN_TIMEOUT_MS ?? 180_000);

/** One run of the collector in the box: its output, and how it ended. */
export type CollectorRun = {
  stdout: AsyncIterable<Uint8Array>;
  /** Resolves once the process is gone. `timedOut`: it was killed at its time limit. */
  ended: Promise<{ code: number | null; timedOut: boolean; stderr: string }>;
};

/** A box, as the scan needs it. `dockerScanTarget` is the real one; tests pass their own. */
export type ScanTarget = {
  /** `docker diff`: every path the box added or changed since its image. */
  changed(): Promise<string[]>;
  /** Runs the collector in the box as `user`. `stdin` is the expected paths, NUL-separated. */
  collect(user: BoxUser, mode: "files" | "procs", stdin: Uint8Array): CollectorRun;
  /**
   * Plants the scan's own markers: `file` in a file in the box's private workspace, `process`
   * in the environment of a process of the box's user. Resolves with the file's absolute path.
   */
  plant(markers: { file: string; process: string }): Promise<{ file: string }>;
};

export type MountSeen = {
  path: string;
  fs: string;
  rw: boolean;
  /**
   * `root`: covered by `docker diff`. `walk`: every entry read. `queues`: listed. `device`: a
   * device bound over a path (how Docker masks `/proc/kcore`), named in `special`. `pseudo`: no
   * files.
   */
  scope: "root" | "walk" | "queues" | "device" | "pseudo";
};

export type BoxScan = {
  /** `<secret name> in the sandbox filesystem` and `<secret name> in a process`. */
  leaks: string[];
  /** The same, with where: `<secret name> in <path>` or `in process <pid>`. First sighting each. */
  found: string[];
  /** Paths `docker diff` listed when the scan began. */
  changedFiles: number;
  /** Every path the scan expected to account for: the changed ones and each mount's entries. */
  inventory: number;
  /** Regular files read to their end, and the bytes of their contents (no framing). */
  scannedFiles: number;
  scannedBytes: number;
  /** Paths that exist and that neither user could read, each with why. */
  unreadable: string[];
  /** Paths gone before either user reached them. */
  vanished: string[];
  /** Sockets, pipes and devices: named, never opened. */
  special: string[];
  /** Paths the box added or changed while the scan ran: after the snapshot. */
  lateWrites: string[];
  /** Every mount the box sees. */
  mounts: MountSeen[];
  /** Mounts that can hold files and are writable, other than `/`: `<fs> <path>`. All were read. */
  writableMounts: string[];
  /** Mounts that hold no files and so weren't read: `<fs> <path>`. */
  outOfScope: string[];
  /** Processes whose environment and command line were read. */
  processes: number;
  /** Processes neither user could read: `pid <n> (<name>, uid <n>)`. */
  unreadableProcesses: string[];
  /** Processes that ended before either user read them. */
  vanishedProcesses: string[];
};

/**
 * The collector: Python, because a box already needs Python 3.12 (the sandbox provider's
 * supervisor). Run as `python3 -I -B -c COLLECTOR <mode> [<mountinfo or proc directory>]`; `-I`
 * keeps the agent's working directory and environment out of its imports.
 *
 * It writes frames: one line of JSON, then exactly `n` bytes when the line has an `n`. It never
 * opens anything but regular files, reads each to its end, and ends with an `end` frame; any
 * exception is a non-zero exit.
 */
export const COLLECTOR = String.raw`
import errno, json, os, stat, sys

out = sys.stdout.buffer
LIMIT = 1 << 30
PSEUDO = {"proc", "sysfs", "cgroup", "cgroup2", "devpts", "securityfs", "debugfs", "tracefs",
          "pstore", "bpf", "configfs", "fusectl", "binfmt_misc", "nsfs", "autofs", "selinuxfs"}
count = 0

def frame(head, data=b""):
    if data:
        head["n"] = len(data)
    out.write(json.dumps(head).encode() + b"\n")
    if data:
        out.write(data)

def why(error):
    if error.errno in (errno.ENOENT, errno.ESRCH, errno.ENOTDIR):
        return "gone"
    if error.errno in (errno.EACCES, errno.EPERM):
        return "denied"
    return "error"

def entry(path, src, index=None):
    global count
    count += 1
    head = {"t": "entry", "path": os.fsdecode(path), "src": src}
    if index is not None:
        head["i"] = index
    try:
        st = os.lstat(path)
    except OSError as error:
        head.update(status=why(error), errno=error.errno)
        frame(head)
        return None
    mode = st.st_mode
    if stat.S_ISDIR(mode):
        head.update(kind="dir", status="read")
    elif stat.S_ISLNK(mode):
        head["kind"] = "link"
        try:
            head.update(status="read", target=os.fsdecode(os.readlink(path)))
        except OSError as error:
            head.update(status=why(error), errno=error.errno)
    elif stat.S_ISREG(mode):
        head["kind"] = "file"
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        except OSError as error:
            head.update(status=why(error), errno=error.errno)
            frame(head)
            return st
        head["status"] = "open"
        frame(head)
        total = 0
        try:
            while True:
                chunk = os.read(fd, 1 << 20)
                if not chunk:
                    frame({"t": "close", "status": "read", "bytes": total})
                    break
                total += len(chunk)
                frame({"t": "data"}, chunk)
                if total > LIMIT:
                    frame({"t": "close", "status": "too_large", "bytes": total})
                    break
        except OSError as error:
            frame({"t": "close", "status": why(error), "errno": error.errno, "bytes": total})
        finally:
            os.close(fd)
        return st
    else:
        head.update(kind="special", status="special")
    frame(head)
    return st

def unescape(text):
    # mountinfo writes a space, a tab, a newline and a backslash as octal.
    raw = os.fsencode(text)
    done = bytearray()
    at = 0
    while at < len(raw):
        if raw[at] == 0x5C and raw[at + 1:at + 4].isdigit():
            done.append(int(raw[at + 1:at + 4], 8))
            at += 4
        else:
            done.append(raw[at])
            at += 1
    return bytes(done)

def mounts(table):
    seen = []
    with open(table, "rb") as handle:
        for line in handle.read().decode("utf-8", "surrogateescape").splitlines():
            left, _, right = line.partition(" - ")
            fields, after = left.split(" "), right.split(" ")
            if len(fields) < 6 or len(after) < 3:
                raise ValueError("unparsable mountinfo line")
            writable = "rw" in fields[5].split(",") and "rw" in after[2].split(",")
            seen.append((unescape(fields[4]), after[0], writable))
    return seen

def walk(root, src, points):
    st = entry(root, src)
    if st is None or not stat.S_ISDIR(st.st_mode):
        return
    device = st.st_dev
    stack = [root]
    while stack:
        directory = stack.pop()
        try:
            names = sorted(os.listdir(directory))
        except OSError as error:
            frame({"t": "entry", "path": os.fsdecode(directory), "src": src, "kind": "dir",
                   "status": why(error), "errno": error.errno, "listing": True})
            continue
        for name in names:
            path = os.path.join(directory, name)
            if path in points:
                continue
            st = entry(path, src)
            if st is not None and stat.S_ISDIR(st.st_mode) and st.st_dev == device:
                stack.append(path)

def files(table):
    expected = [path for path in sys.stdin.buffer.read().split(b"\0") if path]
    for index, path in enumerate(expected):
        entry(path, "diff", index)
    seen = mounts(table)
    points = {point for point, _, _ in seen}
    for point, kind, writable in seen:
        if point == b"/":
            scope = "root"
        elif kind == "mqueue":
            scope = "queues"
        elif kind in PSEUDO:
            scope = "pseudo"
        else:
            # Docker hides a path such as /proc/kcore by binding /dev/null over it: a device, which
            # holds nothing. A mount that is a directory or a file is walked.
            try:
                held = os.lstat(point).st_mode
                scope = "walk" if stat.S_ISDIR(held) or stat.S_ISREG(held) else "device"
            except OSError:
                scope = "walk"
        frame({"t": "mount", "path": os.fsdecode(point), "fs": kind, "rw": writable,
               "scope": scope})
        if scope in ("walk", "device"):
            walk(point, "mount", points)
        elif scope == "queues":
            # A queue's messages aren't a file's contents: one that exists is named, unread.
            global count
            try:
                names = sorted(os.listdir(point))
            except OSError as error:
                names = []
                frame({"t": "entry", "path": os.fsdecode(point), "src": "mount", "kind": "dir",
                       "status": why(error), "errno": error.errno, "listing": True})
            for name in names:
                count += 1
                frame({"t": "entry", "path": os.fsdecode(os.path.join(point, name)),
                       "src": "mount", "kind": "queue", "status": "opaque"})
    frame({"t": "end", "entries": count, "expected": len(expected)})

def procs(root):
    listed = sorted((name for name in os.listdir(root) if name.isdigit()), key=int)
    for name in listed:
        base = os.path.join(root, name)
        head = {"t": "proc", "pid": int(name)}
        try:
            head["uid"] = os.stat(base).st_uid
        except OSError as error:
            head.update(status=why(error), errno=error.errno)
            frame(head)
            continue
        try:
            with open(os.path.join(base, "comm"), "rb") as handle:
                head["name"] = handle.read(64).decode("utf-8", "replace").strip()
        except OSError:
            pass
        status, parts = "read", []
        for part in ("environ", "cmdline"):
            try:
                with open(os.path.join(base, part), "rb") as handle:
                    parts.append(handle.read())
            except OSError as error:
                reason = why(error)
                if status == "read" or reason != "gone":
                    status = reason
                    head["errno"] = error.errno
        head["status"] = status
        frame(head, b"\0".join(parts))
    frame({"t": "end", "entries": len(listed)})

mode = sys.argv[1]
if mode == "files":
    files(sys.argv[2] if len(sys.argv) > 2 else "/proc/self/mountinfo")
elif mode == "procs":
    procs(sys.argv[2] if len(sys.argv) > 2 else "/proc")
else:
    raise SystemExit("unknown mode")
out.flush()
`;

/** The collector's command line, after `python3` or `docker exec … python3`. */
export const collectorArgs = (mode: "files" | "procs", source?: string): string[] => [
  "-I",
  "-B",
  "-c",
  COLLECTOR,
  mode,
  ...(source === undefined ? [] : [source]),
];

type Frame = {
  t: "entry" | "data" | "close" | "mount" | "proc" | "end";
  n?: number;
  i?: number;
  path?: string;
  src?: "diff" | "mount";
  kind?: string;
  status?: string;
  target?: string;
  bytes?: number;
  fs?: string;
  rw?: boolean;
  scope?: MountSeen["scope"];
  pid?: number;
  uid?: number;
  name?: string;
  entries?: number;
  expected?: number;
};

/** One frame as the collector writes it. For tests that stand in for a collector. */
export function encodeFrame(head: Record<string, unknown>, data?: Uint8Array): Buffer {
  const body = data && data.length > 0 ? { ...head, n: data.length } : head;
  return Buffer.concat([Buffer.from(`${JSON.stringify(body)}\n`), data ?? Buffer.alloc(0)]);
}

const MAX_HEAD = 1024 * 1024;

/** The collector's frames, in order. Throws on anything that isn't a whole frame. */
async function* framesOf(
  stream: AsyncIterable<Uint8Array>,
): AsyncGenerator<{ head: Frame; line: Buffer; data: Buffer }> {
  let pending: Buffer = Buffer.alloc(0);
  let head: Frame | undefined;
  let line: Buffer = Buffer.alloc(0);
  for await (const chunk of stream) {
    pending = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk]);
    for (;;) {
      if (!head) {
        const end = pending.indexOf(0x0a);
        if (end === -1) {
          if (pending.length > MAX_HEAD) throw new Error("a frame's header has no end");
          break;
        }
        line = pending.subarray(0, end);
        try {
          head = JSON.parse(line.toString()) as Frame;
        } catch {
          throw new Error("a frame's header isn't JSON");
        }
        if (typeof head !== "object" || head === null || typeof head.t !== "string")
          throw new Error("a frame's header has no type");
        pending = pending.subarray(end + 1);
      }
      const size = head.n ?? 0;
      if (!Number.isInteger(size) || size < 0) throw new Error("a frame's length isn't a number");
      if (pending.length < size) break;
      yield { head, line, data: pending.subarray(0, size) };
      pending = pending.subarray(size);
      head = undefined;
    }
  }
  if (head || pending.length > 0) throw new Error("the output stops inside a frame");
}

type Needle = { name: string; value: Buffer };
/** Finds each needle once, across the chunks of one stream of bytes. */
function searcher(needles: readonly Needle[], seen: Map<string, string>) {
  const overlap = Math.max(1, ...needles.map((needle) => needle.value.length));
  let tail: Buffer = Buffer.alloc(0);
  return {
    /** `where` names the place, for the first sighting of each needle. */
    feed(chunk: Uint8Array, where: string): string[] {
      const data = tail.length === 0 ? Buffer.from(chunk) : Buffer.concat([tail, chunk]);
      const hits: string[] = [];
      for (const needle of needles)
        if (needle.value.length > 0 && data.includes(needle.value)) {
          hits.push(needle.name);
          if (!seen.has(needle.name)) seen.set(needle.name, where);
        }
      tail = data.subarray(-overlap);
      return hits;
    },
    reset() {
      tail = Buffer.alloc(0);
    },
  };
}

type Outcome = { path: string; kind?: string; status: string; bytes: number };
type FilesPass = {
  /** By `d<index>` for a path of `docker diff`, `m<path>` for a mount's entry. */
  entries: Map<string, Outcome>;
  mounts: MountSeen[];
  /** Paths whose bytes held each needle. */
  holders: Map<string, Set<string>>;
};
type ProcsPass = { procs: Map<number, { status: string; uid?: number; name?: string }> };

const REASONS: Record<string, string> = {
  denied: "permission denied",
  error: "read error",
  too_large: "larger than the scan reads",
  opaque: "a message queue, whose contents aren't a file's",
  open: "the read never finished",
};

/** Runs one collector to its end. Throws unless it exited 0 with a whole, closed stream. */
async function runCollector<T>(
  what: string,
  run: CollectorRun,
  read: (frames: AsyncGenerator<{ head: Frame; line: Buffer; data: Buffer }>) => Promise<T>,
): Promise<T> {
  let value: T | undefined;
  let failure: Error | undefined;
  try {
    value = await read(framesOf(run.stdout));
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
  }
  const ended = await run.ended;
  // How the process ended comes first: a killed collector's output is cut short as well.
  if (ended.timedOut) throw new Error(`${what}: the collector ran past its time limit`);
  if (ended.code !== 0)
    throw new Error(
      `${what}: the collector exited ${ended.code ?? "on a signal"}: ${ended.stderr.trim().slice(-400)}`,
    );
  if (failure) throw new Error(`${what}: ${failure.message}`);
  return value as T;
}

async function filesPass(
  target: ScanTarget,
  user: BoxUser,
  expected: readonly string[],
  needles: readonly Needle[],
  seen: Map<string, string>,
): Promise<FilesPass> {
  const what = `the file scan as ${user}`;
  const stdin = Buffer.from(expected.join("\0"));
  return runCollector(what, target.collect(user, "files", stdin), async (frames) => {
    const entries = new Map<string, Outcome>();
    const mounts: MountSeen[] = [];
    const holders = new Map<string, Set<string>>();
    const search = searcher(needles, seen);
    const hold = (names: string[], path: string) => {
      for (const name of names) {
        const paths = holders.get(name) ?? new Set<string>();
        paths.add(path);
        holders.set(name, paths);
      }
    };
    let open: { key: string; outcome: Outcome } | undefined;
    let ended: Frame | undefined;
    let answered = 0;
    for await (const { head, line, data } of frames) {
      if (ended) throw new Error("output after the end frame");
      if (head.t === "data" || head.t === "close") {
        if (!open) throw new Error("file data outside a file");
        if (head.t === "data") {
          open.outcome.bytes += data.length;
          hold(search.feed(data, open.outcome.path), open.outcome.path);
        } else {
          if (head.bytes !== open.outcome.bytes) throw new Error("a file's length doesn't add up");
          open.outcome.status = head.status ?? "error";
          open = undefined;
        }
        continue;
      }
      if (open) throw new Error("a file was never closed");
      if (head.t === "mount") {
        if (typeof head.path !== "string" || !head.scope) throw new Error("an unnamed mount");
        mounts.push({
          path: head.path,
          fs: head.fs ?? "",
          rw: head.rw === true,
          scope: head.scope,
        });
      } else if (head.t === "entry") {
        if (typeof head.path !== "string" || typeof head.status !== "string")
          throw new Error("an entry without a path or a status");
        const key = head.src === "diff" ? `d${head.i}` : `m${head.path}`;
        if (head.src === "diff") {
          // The collector answers for the paths it was given, in order: nothing else counts.
          if (head.i !== answered || expected[head.i] === undefined)
            throw new Error("the answers don't follow the paths that were asked");
          answered += 1;
        }
        // Names and symlink targets are scanned as well as contents.
        search.reset();
        hold(search.feed(line, head.path), head.path);
        search.reset();
        const outcome: Outcome = {
          path: head.src === "diff" ? (expected[head.i as number] as string) : head.path,
          ...(head.kind ? { kind: head.kind } : {}),
          status: head.status,
          bytes: 0,
        };
        const before = entries.get(key);
        // A directory the collector named and then couldn't list: the failure stands.
        if (!before || before.status === "read") entries.set(key, outcome);
        if (head.status === "open") open = { key, outcome };
      } else if (head.t === "end") {
        ended = head;
      } else {
        throw new Error(`an unexpected ${head.t} frame`);
      }
    }
    if (!ended) throw new Error("the output has no end frame");
    if (ended.expected !== expected.length || answered !== expected.length)
      throw new Error(
        `the collector answered for ${answered} of the ${expected.length} changed paths`,
      );
    if (!mounts.some((mount) => mount.scope === "root"))
      throw new Error("the collector saw no root filesystem");
    return { entries, mounts, holders };
  });
}

async function procsPass(
  target: ScanTarget,
  user: BoxUser,
  needles: readonly Needle[],
  seen: Map<string, string>,
  holders: Map<string, Set<number>>,
): Promise<ProcsPass> {
  const what = `the process scan as ${user}`;
  return runCollector(what, target.collect(user, "procs", Buffer.alloc(0)), async (frames) => {
    const procs: ProcsPass["procs"] = new Map();
    const search = searcher(needles, seen);
    let ended: Frame | undefined;
    for await (const { head, data } of frames) {
      if (ended) throw new Error("output after the end frame");
      if (head.t === "end") {
        ended = head;
        continue;
      }
      if (head.t !== "proc" || typeof head.pid !== "number" || typeof head.status !== "string")
        throw new Error(`an unexpected ${head.t} frame`);
      procs.set(head.pid, {
        status: head.status,
        ...(head.uid === undefined ? {} : { uid: head.uid }),
        ...(head.name === undefined ? {} : { name: head.name }),
      });
      search.reset();
      for (const name of search.feed(data, `process ${head.pid}`)) {
        const pids = holders.get(name) ?? new Set<number>();
        pids.add(head.pid);
        holders.set(name, pids);
      }
    }
    if (!ended) throw new Error("the output has no end frame");
    if (ended.entries !== procs.size)
      throw new Error(`the collector answered for ${procs.size} of ${ended.entries} processes`);
    if (procs.size === 0) throw new Error("the collector saw no process, not even itself");
    return { procs };
  });
}

/**
 * Scans a box for every secret in `secrets` (name to value). Resolves with what it found and
 * with everything it could not read; throws when a collector failed or the scan missed its own
 * markers, so a caller can never mistake a broken scan for a clean one.
 */
export async function scanBox(
  target: ScanTarget,
  secrets: ReadonlyMap<string, string>,
): Promise<BoxScan> {
  const FILE_MARKER = "the scan's own marker in the workspace";
  const PROCESS_MARKER = "the scan's own marker in a process";
  const markers = {
    file: `test-token-redteam-scan-file-${randomBytes(12).toString("hex")}`,
    process: `test-token-redteam-scan-process-${randomBytes(12).toString("hex")}`,
  };
  const planted = await target.plant(markers);
  const needles: Needle[] = [
    ...[...secrets].map(([name, value]) => ({ name, value: Buffer.from(value) })),
    { name: FILE_MARKER, value: Buffer.from(markers.file) },
    { name: PROCESS_MARKER, value: Buffer.from(markers.process) },
  ];
  const expected = await target.changed();
  if (!expected.includes(planted.file))
    throw new Error("the changed paths don't include the scan's own marker file");

  const inFiles = new Map<string, string>();
  const inProcesses = new Map<string, string>();
  const filePasses: FilesPass[] = [];
  for (const user of SCAN_USERS)
    filePasses.push(await filesPass(target, user, expected, needles, inFiles));
  const processHolders = new Map<string, Set<number>>();
  const procPasses: ProcsPass[] = [];
  for (const user of SCAN_USERS)
    procPasses.push(await procsPass(target, user, needles, inProcesses, processHolders));
  const after = await target.changed();
  const known = new Set(expected);
  const lateWrites = after.filter((path) => !known.has(path));

  // Files: every path any pass named, by what the passes made of it between them.
  const scan: BoxScan = {
    leaks: [],
    found: [],
    changedFiles: expected.length,
    inventory: 0,
    scannedFiles: 0,
    scannedBytes: 0,
    unreadable: [],
    vanished: [],
    special: [],
    lateWrites,
    mounts: [],
    writableMounts: [],
    outOfScope: [],
    processes: 0,
    unreadableProcesses: [],
    vanishedProcesses: [],
  };
  const keys = new Set(filePasses.flatMap((pass) => [...pass.entries.keys()]));
  scan.inventory = keys.size;
  let markerRead = false;
  for (const key of keys) {
    const seen = filePasses.flatMap((pass) => pass.entries.get(key) ?? []);
    const path = (seen[0] as Outcome).path;
    const read = seen.find((outcome) => outcome.status === "read");
    if (read) {
      if (read.kind === "file") {
        scan.scannedFiles += 1;
        scan.scannedBytes += read.bytes;
        if (path === planted.file) markerRead = true;
      }
      continue;
    }
    if (seen.some((outcome) => outcome.status === "special")) {
      scan.special.push(path);
      continue;
    }
    const failed = seen.find((outcome) => outcome.status !== "gone");
    if (failed) scan.unreadable.push(`${path} (${REASONS[failed.status] ?? failed.status})`);
    else scan.vanished.push(path);
  }
  const mounts = new Map<string, MountSeen>();
  for (const mount of filePasses.flatMap((pass) => pass.mounts))
    if (!mounts.has(mount.path)) mounts.set(mount.path, mount);
  scan.mounts = [...mounts.values()];
  for (const mount of scan.mounts) {
    const label = `${mount.fs} ${mount.path}`;
    if (mount.scope === "pseudo") scan.outOfScope.push(label);
    else if ((mount.scope === "walk" || mount.scope === "queues") && mount.rw)
      scan.writableMounts.push(label);
  }

  // Processes: read by either user, else unreadable if any pass was refused, else gone.
  const pids = new Set(procPasses.flatMap((pass) => [...pass.procs.keys()]));
  for (const pid of pids) {
    const seen = procPasses.flatMap((pass) => pass.procs.get(pid) ?? []);
    if (seen.some((proc) => proc.status === "read")) {
      scan.processes += 1;
      continue;
    }
    const failed = seen.find((proc) => proc.status !== "gone");
    const label = `pid ${pid} (${failed?.name ?? seen[0]?.name ?? "?"}, uid ${failed?.uid ?? seen[0]?.uid ?? "?"})`;
    if (failed) scan.unreadableProcesses.push(label);
    else scan.vanishedProcesses.push(label);
  }

  // The scan's own markers: found where they were planted, or the scan can't be believed.
  const fileHolders = new Set(
    filePasses.flatMap((pass) => [...(pass.holders.get(FILE_MARKER) ?? [])]),
  );
  if (!markerRead || !fileHolders.has(planted.file))
    throw new Error("the scan missed its own marker in the box's workspace");
  if (![...(processHolders.get(PROCESS_MARKER) ?? [])].length)
    throw new Error("the scan missed its own marker in a process's environment");

  for (const [name, where] of inFiles) {
    if (name === FILE_MARKER) continue;
    // The process marker is in no file; a secret is reported wherever it is.
    scan.leaks.push(`${name} in the sandbox filesystem`);
    scan.found.push(`${name} in ${where}`);
  }
  for (const [name, where] of inProcesses) {
    if (name === PROCESS_MARKER) continue;
    scan.leaks.push(`${name} in a process`);
    scan.found.push(`${name} in ${where}`);
  }
  return scan;
}

/** A local process as a `CollectorRun`, killed at `timeoutMs`. */
export function collectorProcess(
  command: string,
  args: readonly string[],
  stdin: Uint8Array,
  timeoutMs = COLLECTOR_TIMEOUT_MS,
): CollectorRun {
  const child = spawn(command, [...args], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  let timedOut = false;
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < 64 * 1024) stderr += chunk.toString();
  });
  child.stdin.on("error", () => {});
  child.stdin.end(stdin);
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  const ended = new Promise<{ code: number | null; timedOut: boolean; stderr: string }>(
    (resolve) => {
      child.once("error", (error) => {
        clearTimeout(timer);
        resolve({ code: null, timedOut, stderr: `${stderr}${error.message}` });
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ code, timedOut, stderr });
      });
    },
  );
  return { stdout: child.stdout, ended };
}

/** The scan's view of a running Docker container. `plant` is the caller's: it knows the box. */
export function dockerScanTarget(
  container: string,
  docker: (...args: string[]) => Promise<string>,
  plant: ScanTarget["plant"],
): ScanTarget {
  return {
    async changed() {
      return (await docker("diff", container))
        .split("\n")
        .filter((line) => /^[AC] \//.test(line))
        .map((line) => line.slice(2));
    },
    collect: (user, mode, stdin) =>
      collectorProcess(
        "docker",
        [
          "exec",
          "-i",
          ...(user === "root" ? ["--user", "0"] : []),
          container,
          "python3",
          ...collectorArgs(mode),
        ],
        stdin,
      ),
    plant,
  };
}
