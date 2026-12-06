/**
 * A small deterministic ZIP writer and reader for the Windows release archives. It needs no
 * `zip` binary, so the same bytes come out on macOS, Linux and Windows. Entries are written in
 * the order given (callers pass byte order), with fixed timestamps, Unix modes in the external
 * attributes and no per-host metadata. It covers what a release needs and nothing more: no
 * ZIP64, encryption, data descriptors or multi-disk archives.
 */
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { crc32, deflateRawSync, inflateRawSync, constants as zlib } from "node:zlib";

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const UTF8 = 0x0800;
const STORE = 0;
const DEFLATE = 8;
const VERSION_NEEDED = 20;
/** Made by Unix (high byte 3), spec version 3.0: readers honour the Unix modes. */
const VERSION_MADE_BY = (3 << 8) | 30;
const EXTENDED_TIMESTAMP = 0x5455;
const MAX_32 = 0xffffffff;

export interface ZipInput {
  /** Archive name with `/` separators; directories may omit the trailing slash. */
  name: string;
  /** Absolute path of the file or directory on disk. */
  path: string;
  /** Permission bits stored for Unix extractors, e.g. 0o755. */
  mode: number;
}

/** MS-DOS date and time fields for a UTC epoch; DOS cannot express years before 1980. */
export function dosDateTime(epoch: number): { date: number; time: number } {
  const at = new Date(epoch * 1000);
  if (at.getUTCFullYear() < 1980) return { date: (1 << 5) | 1, time: 0 };
  return {
    date: ((at.getUTCFullYear() - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate(),
    time: (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | (at.getUTCSeconds() >> 1),
  };
}

function timestampExtra(epoch: number): Buffer {
  if (epoch < 0 || epoch > MAX_32) return Buffer.alloc(0);
  const extra = Buffer.alloc(9);
  extra.writeUInt16LE(EXTENDED_TIMESTAMP, 0);
  extra.writeUInt16LE(5, 2);
  extra.writeUInt8(1, 4); // mtime present
  extra.writeUInt32LE(epoch, 5);
  return extra;
}

function assertName(name: string) {
  if (
    name === "" ||
    name.includes("\\") ||
    name.includes("\0") ||
    name.startsWith("/") ||
    /^[A-Za-z]:/.test(name) ||
    name.split("/").some((part) => part === "..")
  )
    throw new Error(`unsafe ZIP entry name: ${JSON.stringify(name)}`);
}

/** Write `inputs` in order to `output`, deflating each file when that makes it smaller. */
export function writeZip(output: string, inputs: readonly ZipInput[], epoch: number) {
  const { date, time } = dosDateTime(epoch);
  const extra = timestampExtra(epoch);
  const central: Buffer[] = [];
  const fd = openSync(output, "w");
  let offset = 0;
  const write = (buffer: Buffer) => {
    let written = 0;
    while (written < buffer.length)
      written += writeSync(fd, buffer, written, buffer.length - written);
    offset += buffer.length;
  };
  try {
    for (const input of inputs) {
      const directory = statSync(input.path).isDirectory();
      const name = directory && !input.name.endsWith("/") ? `${input.name}/` : input.name;
      assertName(name);
      const nameBytes = Buffer.from(name, "utf8");
      const raw = directory ? Buffer.alloc(0) : readFileSync(input.path);
      const deflated =
        raw.length > 0 ? deflateRawSync(raw, { level: zlib.Z_BEST_COMPRESSION }) : raw;
      const method = deflated.length < raw.length ? DEFLATE : STORE;
      const data = method === DEFLATE ? deflated : raw;
      const crc = raw.length > 0 ? crc32(raw) : 0;
      if (raw.length > MAX_32 || data.length > MAX_32 || offset > MAX_32)
        throw new Error(`ZIP entry too large (ZIP64 unsupported): ${name}`);
      const headerOffset = offset;

      const local = Buffer.alloc(30);
      local.writeUInt32LE(LOCAL, 0);
      local.writeUInt16LE(VERSION_NEEDED, 4);
      local.writeUInt16LE(UTF8, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(date, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(data.length, 18);
      local.writeUInt32LE(raw.length, 22);
      local.writeUInt16LE(nameBytes.length, 26);
      local.writeUInt16LE(extra.length, 28);
      write(local);
      write(nameBytes);
      write(extra);
      write(data);

      const type = directory ? 0o040000 : 0o100000;
      const header = Buffer.alloc(46);
      header.writeUInt32LE(CENTRAL, 0);
      header.writeUInt16LE(VERSION_MADE_BY, 4);
      header.writeUInt16LE(VERSION_NEEDED, 6);
      header.writeUInt16LE(UTF8, 8);
      header.writeUInt16LE(method, 10);
      header.writeUInt16LE(time, 12);
      header.writeUInt16LE(date, 14);
      header.writeUInt32LE(crc, 16);
      header.writeUInt32LE(data.length, 20);
      header.writeUInt32LE(raw.length, 24);
      header.writeUInt16LE(nameBytes.length, 28);
      header.writeUInt16LE(extra.length, 30);
      header.writeUInt16LE(0, 32); // comment
      header.writeUInt16LE(0, 34); // disk
      header.writeUInt16LE(0, 36); // internal attributes
      // Unix mode in the high half; the MS-DOS directory bit in the low half.
      header.writeUInt32LE(
        (((type | (input.mode & 0o7777)) << 16) | (directory ? 0x10 : 0)) >>> 0,
        38,
      );
      header.writeUInt32LE(headerOffset, 42);
      central.push(header, nameBytes, extra);
    }
    if (inputs.length > 0xffff) throw new Error("too many ZIP entries (ZIP64 unsupported)");
    const start = offset;
    for (const buffer of central) write(buffer);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(END, 0);
    end.writeUInt16LE(inputs.length, 8);
    end.writeUInt16LE(inputs.length, 10);
    end.writeUInt32LE(offset - start, 12);
    end.writeUInt32LE(start, 16);
    write(end);
  } finally {
    closeSync(fd);
  }
}

export interface ZipEntry {
  /** Entry name without a trailing slash. */
  name: string;
  directory: boolean;
  /** Unix permission bits, when the archive was made on Unix. */
  mode: number | undefined;
  method: number;
  /** MS-DOS date and time fields as stored. */
  date: number;
  time: number;
  data(): Buffer;
}

/** Parse a ZIP archive's central directory; each entry's data is checked against its CRC. */
export function readZip(file: string): ZipEntry[] {
  const zip = readFileSync(file);
  let end = -1;
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at--) {
    if (zip.readUInt32LE(at) === END) {
      end = at;
      break;
    }
  }
  if (end < 0) throw new Error(`not a ZIP archive: ${file}`);
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const entries: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(at) !== CENTRAL) throw new Error(`corrupt ZIP central directory: ${file}`);
    const madeBy = zip.readUInt16LE(at + 4);
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const time = zip.readUInt16LE(at + 12);
    const date = zip.readUInt16LE(at + 14);
    const crc = zip.readUInt32LE(at + 16);
    const compressed = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const external = zip.readUInt32LE(at + 38);
    const local = zip.readUInt32LE(at + 42);
    const rawName = zip.toString(flags & UTF8 ? "utf8" : "latin1", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    assertName(rawName);
    if (flags & 0x1) throw new Error(`encrypted ZIP entry: ${rawName}`);
    if (method !== STORE && method !== DEFLATE)
      throw new Error(`unsupported ZIP compression ${method}: ${rawName}`);
    if (zip.readUInt32LE(local) !== LOCAL) throw new Error(`corrupt ZIP local header: ${rawName}`);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const directory = rawName.endsWith("/");
    entries.push({
      name: directory ? rawName.slice(0, -1) : rawName,
      directory,
      mode: madeBy >> 8 === 3 ? (external >>> 16) & 0o7777 : undefined,
      method,
      date,
      time,
      data() {
        const stored = zip.subarray(start, start + compressed);
        const data = method === DEFLATE ? inflateRawSync(stored) : Buffer.from(stored);
        if (data.length !== size || (size > 0 ? crc32(data) : 0) !== crc)
          throw new Error(`ZIP entry failed its integrity check: ${rawName}`);
        return data;
      },
    });
  }
  return entries;
}

/** Extract every entry under `destination`, applying stored Unix modes outside Windows. */
export function extractZip(file: string, destination: string) {
  for (const entry of readZip(file)) {
    const path = join(destination, ...entry.name.split("/"));
    if (entry.directory) mkdirSync(path, { recursive: true });
    else {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, entry.data());
    }
    if (entry.mode !== undefined && process.platform !== "win32") chmodSync(path, entry.mode);
  }
}
