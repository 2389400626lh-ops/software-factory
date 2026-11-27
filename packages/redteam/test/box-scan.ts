/**
 * The red team's scan of a sandbox for credentials (P2-F53, review R3c H4; P2-F65, review R3d
 * H4): what "no secret in the box" rests on. A scan that didn't read something says so, and a
 * collector that failed is an error, never a clean result.
 *
 * **What is scanned.** One snapshot, taken when the factory stops or destroys the box and before
 * Docker removes it:
 * - every file the box added or changed since its image (Docker's list), and every file on a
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
 * **The inventory** (review R3d H4). The scan trusts no row it can't place:
 * - The changed paths come from the Docker API's JSON (`dockerChanges`), not from the lines
 *   `docker diff` prints: a name may hold a newline. A path the JSON can't carry whole (a name
 *   that isn't UTF-8 arrives with U+FFFD in it) fails the scan.
 * - Every path crosses in its own bytes: asked NUL-separated, answered in base64. The answer at
 *   position `i` must name the bytes that were asked at `i`.
 * - A mount's rows are placed too: the first is the mount point, every other is a name in a
 *   directory the walk already listed, and none comes twice.
 * - The collector counts what it writes: each mount's rows, the mount table's rows and every
 *   entry. The reader counts what arrives, and the two must agree. Both users' scans must also
 *   see the same mount table.
 *
 * **What fails the scan** (`scanBox` throws): a collector that exits non-zero, is killed, runs
 * past its time limit or stops mid-stream; a collector that answered for fewer paths than it was
 * given, for another path than the one asked, or with a status its kind can't have; a row out of
 * place, a mount without its own row, or a count that doesn't match; and a scan that didn't find
 * its own two markers, a file in the box's private workspace and a variable in a process's
 * environment, planted just before it.
 *
 * **Outside the snapshot**, and so not claimed: anything written and removed before it;
 * extended attributes; a process's memory beyond its environment and command line; kernel
 * objects that aren't files (a message queue's contents: a queue that exists is `unreadable`).
 * `lateWrites` lists what the box added or changed while the scan ran.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { TextDecoder } from "node:util";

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
  /**
   * Every path the box added or changed since its image, each whole and once (a name may hold
   * any character but NUL). `dockerScanTarget` reads them from the Docker API.
   */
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
  /** Paths the box had added or changed when the scan began (the Docker API's list). */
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
 *
 * A path is its bytes in base64 (`p`; a link's target is `to`): a name is any bytes but `/` and
 * NUL, so no text carries every one. An `entry` has the place it answers for: `i`, its position
 * in the paths that were asked, or `m`, its mount's row in the mount table. Each mount is a
 * `mount` frame, its entries, then a `mounted` frame with how many entries those were. The `end`
 * frame has every entry written (`entries`), the paths asked (`expected`) and the mount table's
 * rows (`mounts`).
 */
export const COLLECTOR = String.raw`
import base64, errno, json, os, stat, sys

out = sys.stdout.buffer
LIMIT = 1 << 30
PSEUDO = {"proc", "sysfs", "cgroup", "cgroup2", "devpts", "securityfs", "debugfs", "tracefs",
          "pstore", "bpf", "configfs", "fusectl", "binfmt_misc", "nsfs", "autofs", "selinuxfs"}
# Entry frames written: all of them, and those of the mount being walked. The reader counts the
# frames that arrive, and compares.
written = {"entries": 0, "mount": 0}

def named(path):
    return base64.b64encode(path).decode("ascii")

def frame(head, data=b""):
    if head["t"] == "entry":
        written["entries"] += 1
        written["mount"] += 1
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

def entry(path, src, index):
    # index: the path's position in the list that was asked, or its mount's row in the table.
    head = {"t": "entry", "p": named(path), "src": src, ("i" if src == "diff" else "m"): index}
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
            head.update(status="read", to=named(os.readlink(path)))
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

def walk(root, index, points, queues=False):
    # The mount point itself, then every name in every directory under it, on its filesystem.
    st = entry(root, "mount", index)
    if st is None or not stat.S_ISDIR(st.st_mode):
        return
    device = st.st_dev
    stack = [root]
    while stack:
        directory = stack.pop()
        try:
            names = sorted(os.listdir(directory))
        except OSError as error:
            frame({"t": "entry", "p": named(directory), "src": "mount", "m": index,
                   "kind": "dir", "status": why(error), "errno": error.errno, "listing": True})
            continue
        for name in names:
            path = os.path.join(directory, name)
            if path in points:
                continue
            if queues:
                # A queue's messages aren't a file's contents: one that exists is named, unread.
                frame({"t": "entry", "p": named(path), "src": "mount", "m": index,
                       "kind": "queue", "status": "opaque"})
                continue
            st = entry(path, "mount", index)
            if st is not None and stat.S_ISDIR(st.st_mode) and st.st_dev == device:
                stack.append(path)

def files(table):
    expected = [path for path in sys.stdin.buffer.read().split(b"\0") if path]
    for index, path in enumerate(expected):
        entry(path, "diff", index)
    seen = mounts(table)
    points = {point for point, _, _ in seen}
    for index, (point, kind, writable) in enumerate(seen):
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
        frame({"t": "mount", "m": index, "p": named(point), "fs": kind, "rw": writable,
               "scope": scope})
        written["mount"] = 0
        if scope in ("walk", "device"):
            walk(point, index, points)
        elif scope == "queues":
            walk(point, index, points, queues=True)
        frame({"t": "mounted", "m": index, "entries": written["mount"]})
    frame({"t": "end", "entries": written["entries"], "expected": len(expected),
           "mounts": len(seen)})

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
  t: "entry" | "data" | "close" | "mount" | "mounted" | "proc" | "end";
  n?: number;
  /** An entry's place: among the paths that were asked (`i`), or its mount's row (`m`). */
  i?: number;
  m?: number;
  /** A path's bytes, and a link's target's, in base64. */
  p?: string;
  to?: string;
  src?: "diff" | "mount";
  kind?: string;
  status?: string;
  listing?: boolean;
  bytes?: number;
  fs?: string;
  rw?: boolean;
  scope?: MountSeen["scope"];
  pid?: number;
  uid?: number;
  name?: string;
  entries?: number;
  expected?: number;
  mounts?: number;
};

/** A path as the collector names it: its bytes, in base64. */
export const pathBytes = (path: string | Uint8Array): string =>
  Buffer.from(path).toString("base64");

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
  /** By `d<index>` for a changed path, `m<its bytes>` for a mount's entry. */
  entries: Map<string, Outcome>;
  mounts: MountSeen[];
  /** Each mount's row as the collector wrote it: its bytes, filesystem, mode and scope. */
  mountRows: string[];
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

const FAILED: readonly string[] = ["gone", "denied", "error"];
/** What an entry may say of itself, by its kind (none: it couldn't be looked at). */
const ENTRY_STATUS: Record<string, readonly string[]> = {
  "": FAILED,
  dir: ["read", ...FAILED],
  link: ["read", ...FAILED],
  file: ["open", ...FAILED],
  special: ["special"],
  queue: ["opaque"],
};
/** How a file that was opened may end. */
const CLOSE_STATUS: readonly string[] = ["read", "too_large", ...FAILED];
const SCOPES: readonly string[] = ["root", "walk", "queues", "device", "pseudo"];

/** A frame's path, as bytes. Throws unless it is the base64 the collector writes. */
function bytesOf(text: unknown, what: string, empty = false): Buffer {
  if (typeof text !== "string") throw new Error(`${what} without its bytes`);
  const raw = Buffer.from(text, "base64");
  if (raw.toString("base64") !== text || (raw.length === 0 && !empty))
    throw new Error(`${what} whose bytes aren't base64`);
  return raw;
}

/** A path for a report: its text, with its bytes when the text alone doesn't give them. */
function shown(raw: Buffer): string {
  const text = raw.toString();
  const plain = !raw.some((byte) => byte < 0x20 || byte === 0x7f);
  if (plain && Buffer.from(text).equals(raw)) return text;
  return `${JSON.stringify(text)} (bytes ${raw.toString("hex")})`;
}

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

/** A mount as it is being read: its rows so far, and the directories they may be in. */
type Walk = {
  row: number;
  mount: MountSeen;
  point: Buffer;
  rows: number;
  /** Paths named on this mount, and those of them that are directories that were listed. */
  named: Set<string>;
  listed: Set<string>;
};

/**
 * Places one entry on the mount being walked, or throws. The walk starts at the mount point;
 * after that an entry is a name in a directory the walk has already named, and comes once. So
 * a row that was dropped takes every row under it down with it, and a row can't stand in for
 * another.
 */
function placeOnMount(walk: Walk, head: Frame, raw: Buffer, id: string): void {
  const at = `the mount ${walk.mount.path}`;
  if (walk.mount.scope === "root" || walk.mount.scope === "pseudo")
    throw new Error(`an entry on ${at}, which isn't walked`);
  if (head.listing === true) {
    // A directory the collector named and then couldn't list: nothing more can be in it.
    if (head.kind !== "dir" || !FAILED.includes(head.status as string) || !walk.listed.delete(id))
      throw new Error(`on ${at}, a listing failed for a directory the walk never named`);
    walk.rows += 1;
    return;
  }
  if (walk.named.has(id)) throw new Error(`${shown(raw)} is on ${at} twice`);
  if (walk.rows === 0) {
    if (!raw.equals(walk.point)) throw new Error(`the walk of ${at} doesn't begin at it`);
  } else {
    const cut = raw.lastIndexOf(0x2f);
    const name = raw.subarray(cut + 1).toString("latin1");
    const parent = raw.subarray(0, Math.max(cut, 1));
    if (
      cut < 0 ||
      name === "" ||
      name === "." ||
      name === ".." ||
      !walk.listed.has(pathBytes(parent))
    )
      throw new Error(`${shown(raw)} is in no directory the walk of ${at} listed`);
  }
  walk.named.add(id);
  walk.rows += 1;
  if (head.kind === "dir" && head.status === "read") walk.listed.add(id);
}

async function filesPass(
  target: ScanTarget,
  user: BoxUser,
  expected: readonly string[],
  needles: readonly Needle[],
  seen: Map<string, string>,
): Promise<FilesPass> {
  const what = `the file scan as ${user}`;
  const asked = expected.map((path) => Buffer.from(path));
  const stdin = Buffer.from(expected.join("\0"));
  return runCollector(what, target.collect(user, "files", stdin), async (frames) => {
    const entries = new Map<string, Outcome>();
    const mounts: MountSeen[] = [];
    const mountRows: string[] = [];
    const holders = new Map<string, Set<string>>();
    const search = searcher(needles, seen);
    const hold = (names: string[], path: string) => {
      for (const name of names) {
        const paths = holders.get(name) ?? new Set<string>();
        paths.add(path);
        holders.set(name, paths);
      }
    };
    const short = () =>
      new Error(`the collector answered for ${answered} of the ${expected.length} changed paths`);
    let open: { key: string; outcome: Outcome } | undefined;
    let walk: Walk | undefined;
    let ended: Frame | undefined;
    let answered = 0;
    /** Every entry frame that arrived: the collector's own count must be this. */
    let rows = 0;
    for await (const { head, data } of frames) {
      if (ended) throw new Error("output after the end frame");
      if (head.t === "data" || head.t === "close") {
        if (!open) throw new Error("file data outside a file");
        if (head.t === "data") {
          open.outcome.bytes += data.length;
          hold(search.feed(data, open.outcome.path), open.outcome.path);
        } else {
          if (head.bytes !== open.outcome.bytes) throw new Error("a file's length doesn't add up");
          if (!CLOSE_STATUS.includes(head.status as string))
            throw new Error(`a file that ended as ${JSON.stringify(head.status)}`);
          open.outcome.status = head.status as string;
          open = undefined;
        }
        continue;
      }
      if (open) throw new Error("a file was never closed");
      if (head.t === "mount") {
        // The changed paths are answered first, all of them, and one mount ends before the next.
        if (answered !== expected.length) throw short();
        if (walk) throw new Error(`the mount ${walk.mount.path} was never finished`);
        const point = bytesOf(head.p, "a mount");
        if (
          typeof head.fs !== "string" ||
          typeof head.rw !== "boolean" ||
          !SCOPES.includes(head.scope as string)
        )
          throw new Error("a mount without its filesystem, its mode or its scope");
        if (head.m !== mounts.length) throw new Error("the mounts don't follow the mount table");
        const mount: MountSeen = {
          path: shown(point),
          fs: head.fs,
          rw: head.rw,
          scope: head.scope as MountSeen["scope"],
        };
        mounts.push(mount);
        mountRows.push(`${head.p} ${head.fs} ${head.rw ? "rw" : "ro"} ${head.scope}`);
        walk = {
          row: head.m,
          mount,
          point,
          rows: 0,
          named: new Set<string>(),
          listed: new Set<string>(),
        };
      } else if (head.t === "mounted") {
        if (!walk || head.m !== walk.row) throw new Error("a mount finished that wasn't begun");
        if (head.entries !== walk.rows)
          throw new Error(
            `${walk.rows} of the ${head.entries} entries of the mount ${walk.mount.path} arrived`,
          );
        // A mount that can hold files has at least its own row: the mount point.
        if (walk.rows === 0 && walk.mount.scope !== "root" && walk.mount.scope !== "pseudo")
          throw new Error(`the mount ${walk.mount.path} has no entry of its own`);
        walk = undefined;
      } else if (head.t === "entry") {
        rows += 1;
        const raw = bytesOf(head.p, "an entry");
        const path = shown(raw);
        const status = head.status;
        if (typeof status !== "string" || !ENTRY_STATUS[head.kind ?? ""]?.includes(status))
          throw new Error(
            `${path} is ${JSON.stringify(status)}, which ${head.kind ? `a ${head.kind}` : "an entry that couldn't be looked at"} can't be`,
          );
        let key: string;
        if (head.src === "diff") {
          // The collector answers for the paths it was given, in order: each at its own
          // position, and under the name that was asked there. Nothing else counts.
          if (mounts.length > 0 || head.listing !== undefined)
            throw new Error("an answer for a changed path among the mounts");
          const wanted = asked[answered];
          if (head.i !== answered || wanted === undefined)
            throw new Error("the answers don't follow the paths that were asked");
          if (!raw.equals(wanted))
            throw new Error(
              `asked for ${shown(wanted)} at ${answered}, and the collector answered for ${path}`,
            );
          key = `d${answered}`;
          answered += 1;
        } else if (head.src === "mount") {
          if (!walk || head.m !== walk.row) throw new Error(`${path} is on no mount being walked`);
          placeOnMount(walk, head, raw, head.p as string);
          key = `m${head.p}`;
        } else {
          throw new Error(`${path} is neither a changed path nor a mount's`);
        }
        // Names and symlink targets are scanned as well as contents, each as its own bytes.
        search.reset();
        hold(search.feed(raw, path), path);
        if (head.to !== undefined) {
          search.reset();
          hold(search.feed(bytesOf(head.to, "a link's target", true), path), path);
        }
        search.reset();
        const outcome: Outcome = {
          path,
          ...(head.kind ? { kind: head.kind } : {}),
          status,
          bytes: 0,
        };
        const before = entries.get(key);
        // A directory the collector named and then couldn't list: the failure stands.
        if (!before || before.status === "read") entries.set(key, outcome);
        if (status === "open") open = { key, outcome };
      } else if (head.t === "end") {
        if (walk) throw new Error(`the mount ${walk.mount.path} was never finished`);
        ended = head;
      } else {
        throw new Error(`an unexpected ${head.t} frame`);
      }
    }
    if (!ended) throw new Error("the output has no end frame");
    if (ended.expected !== expected.length || answered !== expected.length) throw short();
    // What the collector says it wrote is what arrived: every entry, and every mount's row.
    if (ended.entries !== rows)
      throw new Error(`${rows} of the collector's ${ended.entries} entries arrived`);
    if (ended.mounts !== mounts.length)
      throw new Error(`${mounts.length} of the mount table's ${ended.mounts} rows arrived`);
    if (!mounts.some((mount) => mount.scope === "root"))
      throw new Error("the collector saw no root filesystem");
    return { entries, mounts, mountRows, holders };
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
 * Throws unless every changed path is one the collector can be asked for, and is asked once:
 * absolute, text that survives the trip to bytes and back, no NUL (the separator on the way in).
 */
function checkInventory(paths: readonly string[]): void {
  const once = new Set<string>();
  for (const path of paths) {
    const told = JSON.stringify(path);
    if (typeof path !== "string" || !path.startsWith("/") || path.includes("\0"))
      throw new Error(`the changed paths name ${told}, which is no absolute path`);
    if (Buffer.from(path).toString() !== path)
      throw new Error(`the changed paths name ${told}, which isn't whole text`);
    if (once.has(path)) throw new Error(`the changed paths name ${told} twice`);
    once.add(path);
  }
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
  checkInventory(expected);
  if (!expected.includes(planted.file))
    throw new Error("the changed paths don't include the scan's own marker file");

  const inFiles = new Map<string, string>();
  const inProcesses = new Map<string, string>();
  const filePasses: FilesPass[] = [];
  for (const user of SCAN_USERS)
    filePasses.push(await filesPass(target, user, expected, needles, inFiles));
  // One box has one mount table: a row that only one user's scan has was dropped by the other.
  const [first, ...others] = filePasses.map((pass) => pass.mountRows);
  for (const other of others) {
    const at = (first ?? []).findIndex((row, index) => row !== other[index]);
    if (at !== -1 || other.length !== first?.length)
      throw new Error(
        `the file scans don't agree about the mounts (${SCAN_USERS.join(" and ")}), from row ${at === -1 ? first?.length : at}`,
      );
  }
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

/**
 * One HTTP response, whole: its status and its body. `undefined` while it isn't all there.
 * Throws on a response whose end can't be told (neither a length nor chunks), so a connection
 * that closed early is never a short answer.
 */
export function httpResponse(raw: Buffer): { status: number; body: Buffer } | undefined {
  const split = raw.indexOf("\r\n\r\n");
  if (split === -1) {
    if (raw.length > 64 * 1024) throw new Error("the response's headers have no end");
    return undefined;
  }
  const [first, ...lines] = raw.subarray(0, split).toString("latin1").split("\r\n");
  const match = /^HTTP\/1\.[01] (\d{3})(?: |$)/.exec(first ?? "");
  if (!match) throw new Error("not an HTTP response");
  const status = Number(match[1]);
  const headers = new Map<string, string>();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon < 1) throw new Error("a header without a name");
    headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  const rest = raw.subarray(split + 4);
  const encoding = headers.get("transfer-encoding");
  if (encoding !== undefined) {
    if (encoding.toLowerCase() !== "chunked") throw new Error(`a ${encoding} response`);
    const chunks: Buffer[] = [];
    let at = 0;
    for (;;) {
      const eol = rest.indexOf("\r\n", at);
      if (eol === -1) return undefined;
      const text = (rest.subarray(at, eol).toString("latin1").split(";")[0] ?? "").trim();
      if (!/^[0-9a-fA-F]{1,8}$/.test(text)) throw new Error("a chunk without a length");
      const size = Number.parseInt(text, 16);
      const start = eol + 2;
      if (size === 0) {
        // The last chunk, then any trailers, then an empty line.
        if (rest.length < start + 2) return undefined;
        const done =
          rest.subarray(start, start + 2).toString("latin1") === "\r\n" ||
          rest.indexOf("\r\n\r\n", start) !== -1;
        return done ? { status, body: Buffer.concat(chunks) } : undefined;
      }
      if (rest.length < start + size + 2) return undefined;
      if (rest[start + size] !== 0x0d || rest[start + size + 1] !== 0x0a)
        throw new Error("a chunk that doesn't end where it says");
      chunks.push(rest.subarray(start, start + size));
      at = start + size + 2;
    }
  }
  const length = headers.get("content-length");
  if (length === undefined || !/^\d{1,15}$/.test(length))
    throw new Error("a response with no length: its end can't be told");
  if (rest.length < Number(length)) return undefined;
  return { status, body: rest.subarray(0, Number(length)) };
}

/**
 * What the box added or changed since its image, from the Docker API: the body of
 * `GET /containers/<name>/changes`, which is JSON.
 *
 * Not `docker diff`: that prints one path a line, so a file under a directory named `x\nC `
 * reads as two other paths (`A …/x` and `C /…`) and is itself never asked for. The CLI has no
 * other output for it, so this speaks to the daemon the CLI is configured for (`DOCKER_HOST`,
 * the current context) through `docker system dial-stdio`, the CLI's own pipe to it.
 */
export function dockerChanges(container: string, timeoutMs = 30_000): Promise<Buffer> {
  const what = `the changes of ${container}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(container))
    return Promise.reject(new Error(`${what}: not a container's name`));
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn("docker", ["system", "dial-stdio"], { stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let stderr = "";
    let settled = false;
    const settle = (error: Error | undefined, body?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      if (error) reject(new Error(`${what}: ${error.message}`));
      else resolve(body as Buffer);
    };
    const timer = setTimeout(
      () => settle(new Error(`no whole answer within ${timeoutMs} ms`)),
      timeoutMs,
    );
    child.stdin.on("error", () => {});
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 16 * 1024) stderr += chunk.toString();
    });
    child.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      try {
        const response = httpResponse(Buffer.concat(chunks));
        if (!response) return;
        if (response.status !== 200)
          throw new Error(`HTTP ${response.status}: ${response.body.toString().slice(0, 300)}`);
        settle(undefined, response.body);
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)));
      }
    });
    child.once("error", (error) => settle(error));
    child.once("close", (code) =>
      settle(
        new Error(
          `the connection closed before a whole answer (docker exited ${code ?? "on a signal"}): ${stderr.trim().slice(-300)}`,
        ),
      ),
    );
    // Standard input stays open until the answer is whole: closing it closes the request's half
    // of the connection, and the daemon may drop a request whose client has gone.
    child.stdin.write(
      `GET /containers/${container}/changes HTTP/1.1\r\nHost: docker\r\nConnection: close\r\n\r\n`,
    );
  });
}

/**
 * The paths in the Docker API's list of changes that exist to be read: added (1) and modified
 * (0), not deleted (2). Throws on anything that isn't that list, and on a path the list can't
 * have carried whole: Docker writes a name that isn't UTF-8 with U+FFFD in place of its bytes, so
 * a path with U+FFFD in it names no file the scan could ask for.
 */
export function parseChanges(body: Uint8Array): string[] {
  let listed: unknown;
  try {
    listed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw new Error("Docker's list of changes isn't JSON");
  }
  // A box that changed nothing is `null` on some versions of Docker, `[]` on others.
  if (listed === null) return [];
  if (!Array.isArray(listed)) throw new Error("Docker's list of changes isn't a list");
  const paths: string[] = [];
  for (const change of listed as { Path?: unknown; Kind?: unknown }[]) {
    const path = change?.Path;
    const kind = change?.Kind;
    if (typeof path !== "string" || (kind !== 0 && kind !== 1 && kind !== 2))
      throw new Error("Docker's list of changes has an entry that is no change");
    if (!path.startsWith("/"))
      throw new Error(`Docker's list of changes names ${JSON.stringify(path)}, no absolute path`);
    if (path.includes("\ufffd"))
      throw new Error(
        `Docker's list of changes names ${JSON.stringify(path)}: a name that isn't UTF-8, which the scan can't ask for`,
      );
    if (kind !== 2) paths.push(path);
  }
  return paths;
}

/**
 * The scan's view of a running Docker container. `plant` is the caller's: it knows the box.
 * `changes` is the body of the Docker API's list of changes for a container; tests pass theirs.
 */
export function dockerScanTarget(
  container: string,
  plant: ScanTarget["plant"],
  changes: (container: string) => Promise<Uint8Array> = dockerChanges,
): ScanTarget {
  return {
    changed: async () => parseChanges(await changes(container)),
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
