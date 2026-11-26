/**
 * `factory findings` (P2-11): its arguments, its window, and the report from a ledger file and
 * from the event store `factory up` writes. The report itself is @agentrail/ledger's, and its
 * golden files are there (packages/ledger/test/findings-golden).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "@agentrail/store";
import { afterEach, describe, expect, it } from "vitest";
import { sqliteOpen } from "../../core/test/stores.ts";
import { parseArgs } from "../src/args.ts";
import { findingsCommand, findingsWindow } from "../src/findings.ts";
import { parseFindingsArgs, parseSince } from "../src/findings-args.ts";
import { readStoreFile, snapshotSqlite } from "../src/findings-snapshot.ts";
import { ledgerImport, openLog } from "../src/ledger.ts";
import { runAsync } from "../src/main.ts";

const repoRoot = join(import.meta.dirname, "../../../");
const exampleLedger = join(repoRoot, "examples/ledger/ledger.jsonl");
/** A golden file as the renderer writes it (Biome formats the JSON ones). */
const golden = (name: string) => {
  const text = readFileSync(join(repoRoot, "packages/ledger/test/findings-golden", name), "utf8");
  return name.endsWith(".json") ? `${JSON.stringify(JSON.parse(text), null, 2)}\n` : text;
};

const openStore = (path: string) => openSqlite(sqliteOpen, path);
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "factory-findings-test-"));
  dirs.push(dir);
  return dir;
}

const findings = (cwd: string, ...flags: string[]) =>
  runAsync(["findings", ...flags], {
    cwd,
    openStore,
    now: () => Date.parse("2026-11-25T00:00:00Z"),
  });

describe("factory findings arguments", () => {
  it("defaults to the last seven days, as Markdown, from the state directory", () => {
    expect(parseFindingsArgs([])).toEqual({
      ok: true,
      args: {
        since: { kind: "duration", ms: 7 * 86_400_000, text: "7d" },
        until: undefined,
        ledger: undefined,
        stateDir: undefined,
        json: false,
      },
    });
    expect(parseArgs(["findings", "--json"])).toMatchObject({
      command: "findings",
      args: { json: true },
    });
  });

  it("takes durations in hours, days and weeks, and dates", () => {
    expect(parseSince("36h")).toEqual({ kind: "duration", ms: 36 * 3_600_000, text: "36h" });
    expect(parseSince("2w")).toEqual({ kind: "duration", ms: 14 * 86_400_000, text: "2w" });
    expect(parseSince("2026-11-01")).toEqual({ kind: "time", at: "2026-11-01T00:00:00.000Z" });
    expect(parseSince("2026-11-01T12:00:00+02:00")).toEqual({
      kind: "time",
      at: "2026-11-01T10:00:00.000Z",
    });
    for (const bad of ["0d", "7", "7m", "-7d", "1.5d", "yesterday", "2026-13-45"])
      expect(parseSince(bad), bad).toBeUndefined();
  });

  it("rejects bad options", () => {
    const message = (argv: string[]) => {
      const p = parseFindingsArgs(argv);
      return p !== "help" && !p.ok ? p.message : undefined;
    };
    expect(message(["--since", "soon"])).toMatch(/--since needs/);
    expect(message(["--since"])).toMatch(/--since needs/);
    expect(message(["--until", "7d"])).toMatch(/--until needs/);
    expect(message(["--json=yes"])).toBe("--json takes no value");
    expect(message(["--ledger", "a.jsonl", "--state-dir", "s"])).toMatch(/together/);
    expect(message(["--top"])).toBe("unknown option: --top");
    expect(message(["extra"])).toBe("unexpected argument: extra");
    expect(parseFindingsArgs(["--help"])).toBe("help");
    expect(parseArgs(["findings", "--since", "soon"])).toMatchObject({ command: "error" });
  });

  it("puts the window's end at --until, or now", () => {
    const since = { kind: "duration" as const, ms: 86_400_000, text: "1d" };
    expect(findingsWindow({ since, until: undefined }, Date.parse("2026-11-25T06:00:00Z"))).toEqual(
      {
        ok: true,
        window: { from: "2026-11-24T06:00:00.000Z", to: "2026-11-25T06:00:00.000Z" },
      },
    );
    expect(
      findingsWindow(
        {
          since: { kind: "time", at: "2026-11-26T00:00:00.000Z" },
          until: "2026-11-25T00:00:00.000Z",
        },
        0,
      ),
    ).toMatchObject({ ok: false });
  });
});

describe("factory findings on a ledger file", () => {
  it("prints the golden Markdown and JSON for the example ledger", async () => {
    const md = await findings(repoRoot, "--ledger", exampleLedger, "--until", "2026-11-25");
    expect(md).toEqual({ code: 0, stdout: golden("example.md"), stderr: "" });
    const json = await findings(repoRoot, "--ledger", exampleLedger, "--json");
    expect(json).toEqual({ code: 0, stdout: golden("example.json"), stderr: "" });
  });

  it("an empty ledger gives one line", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "empty.jsonl"), "");
    const out = await findings(dir, "--ledger", "empty.jsonl", "--since", "2d");
    expect(out).toEqual({
      code: 0,
      stdout:
        "No findings: the ledger has no entries from 2026-11-23T00:00:00.000Z to 2026-11-25T00:00:00.000Z.\n",
      stderr: "",
    });
  });

  it("a shorter window leaves the revert out", async () => {
    const out = await findings(repoRoot, "--ledger", exampleLedger, "--since", "3d");
    expect(out.code).toBe(0);
    // Only le_8f2c finished in the last three days (2026-11-22 to 2026-11-25), and it trips nothing.
    expect(out.stdout).toBe(
      "No findings in 1 ledger entry from 2026-11-22T00:00:00.000Z to 2026-11-25T00:00:00.000Z.\n",
    );
  });

  it("reports bad lines and fails when nothing could be read", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "bad.jsonl"), "{not json\n");
    const bad = await findings(dir, "--ledger", "bad.jsonl");
    expect(bad.code).toBe(1);
    expect(bad.stderr).toMatch(/bad\.jsonl:1:/);
    expect(bad.stderr).toMatch(/no ledger entries could be read/);
    const missing = await findings(dir, "--ledger", "missing.jsonl");
    expect(missing).toEqual({
      code: 1,
      stdout: "",
      stderr: "factory: cannot read missing.jsonl\n",
    });
  });

  it("an empty window is a usage error", async () => {
    const out = await findings(repoRoot, "--ledger", exampleLedger, "--since", "2026-12-01");
    expect(out.code).toBe(2);
    expect(out.stderr).toMatch(/--since must come before --until/);
  });
});

describe("factory findings on the event store", () => {
  it("reads the ledger `factory up` keeps, from a copy of its store", async () => {
    const dir = tempDir();
    const stateDir = join(dir, "state");
    let imported = "";
    const code = await ledgerImport(
      { file: exampleLedger, stateDir, json: false },
      { openStore, cwd: dir, out: (t) => (imported += t), err: () => {} },
    );
    expect(code).toBe(0);
    expect(imported).toMatch(/6 added/);
    const before = readFileSync(join(stateDir, "factory.sqlite"));

    const md = await findings(dir, "--state-dir", "state", "--until", "2026-11-25");
    expect(md).toEqual({ code: 0, stdout: golden("example.md"), stderr: "" });
    const json = await findings(dir, "--state-dir", "state", "--json");
    expect(json).toEqual({ code: 0, stdout: golden("example.json"), stderr: "" });
    // Read from a copy: the store file is unchanged.
    expect(readFileSync(join(stateDir, "factory.sqlite")).equals(before)).toBe(true);
  });

  it("fails without creating a store where there is none", async () => {
    const dir = tempDir();
    const out = await findings(dir, "--state-dir", "nowhere");
    expect(out.code).toBe(1);
    expect(out.stderr).toMatch(/no event store in .*nowhere/);
  });

  it("reads one consistent state while a writer appends to the store", async () => {
    const dir = tempDir();
    const stateDir = join(dir, "state");
    const lines = readFileSync(exampleLedger, "utf8").trimEnd().split("\n");
    writeFileSync(join(dir, "first.jsonl"), `${lines.slice(0, -1).join("\n")}\n`);
    const quiet = { openStore, cwd: dir, out: () => {}, err: () => {} };
    expect(await ledgerImport({ file: "first.jsonl", stateDir, json: false }, quiet)).toBe(0);

    // The writer appends the last entry (a commit, under the store's exclusive lock) just after
    // findings has read the database file and before it reads the journal.
    const db = join(stateDir, "factory.sqlite");
    let wrote = false;
    let out = "";
    let err = "";
    const code = await findingsCommand(
      {
        since: { kind: "duration", ms: 7 * 86_400_000, text: "7d" },
        until: "2026-11-25",
        ledger: undefined,
        stateDir: "state",
        json: false,
      },
      {
        openStore,
        cwd: dir,
        out: (t) => (out += t),
        err: (t) => (err += t),
        snapshot: {
          read: async (path) => {
            const bytes = await readStoreFile(path);
            if (path === db && !wrote) {
              wrote = true;
              const imported = await ledgerImport(
                { file: exampleLedger, stateDir, json: false },
                quiet,
              );
              expect(imported).toBe(0);
            }
            return bytes;
          },
          pause: async () => {},
        },
      },
    );
    expect(wrote).toBe(true);
    expect({ code, out, err }).toEqual({ code: 0, out: golden("example.md"), err: "" });
  });

  it("reads the store while `factory up` holds its lock", async () => {
    const dir = tempDir();
    const stateDir = join(dir, "state");
    const quiet = { openStore, cwd: dir, out: () => {}, err: () => {} };
    expect(await ledgerImport({ file: exampleLedger, stateDir, json: false }, quiet)).toBe(0);
    // `factory up` keeps the store open, with SQLite's exclusive lock, until it stops.
    const log = await openLog(quiet, stateDir);
    try {
      const md = await findings(dir, "--state-dir", "state", "--until", "2026-11-25");
      expect(md).toEqual({ code: 0, stdout: golden("example.md"), stderr: "" });
    } finally {
      await log.close();
    }
  });
});

describe("snapshotSqlite", () => {
  const fakeFiles = (versions: string[]) => {
    let reads = 0;
    return {
      read: async (path: string) => {
        if (!path.endsWith(".sqlite"))
          return path.endsWith("-journal") ? Buffer.from("j") : undefined;
        const v = versions[Math.min(reads++, versions.length - 1)];
        return v === undefined ? undefined : Buffer.from(v);
      },
      pause: async () => {},
    };
  };

  it("copies the files once two reads in a row agree", async () => {
    const dir = tempDir();
    const copy = join(dir, "copy.sqlite");
    await snapshotSqlite(join(dir, "live.sqlite"), copy, fakeFiles(["a", "b", "c", "c"]));
    expect(readFileSync(copy, "utf8")).toBe("c");
    expect(readFileSync(`${copy}-journal`, "utf8")).toBe("j");
    expect(existsSync(`${copy}-wal`)).toBe(false);
  });

  it("gives up on files that never stop changing", async () => {
    const dir = tempDir();
    const versions = Array.from({ length: 10 }, (_, i) => String(i));
    await expect(
      snapshotSqlite(join(dir, "live.sqlite"), join(dir, "copy.sqlite"), {
        ...fakeFiles(versions),
        attempts: 5,
      }),
    ).rejects.toThrow(/kept changing/);
    expect(existsSync(join(dir, "copy.sqlite"))).toBe(false);
  });
});
