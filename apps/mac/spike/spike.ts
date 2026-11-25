/**
 * ADR-0010 spike: builds the same minimal shell on Electron and on Electrobun, then measures
 * bundle size, cold start and idle memory on this Mac. Bun only; macOS only.
 *
 *   bun apps/mac/spike/spike.ts build      # both shells, into $SPIKE_DIR (outside the repo)
 *   bun apps/mac/spike/spike.ts measure    # sizes, 1 cold + N warm starts, idle memory
 *
 * Downloads (once): electron@45.4.1 from npm and its framework zip from GitHub Releases
 * (checked against the checksums.json inside the npm package); electrobun@2.0.7 from npm, which
 * fetches Hutch 0.30.0, Bun 1.4.4 and the Electrobun core from GitHub Releases (sha256-checked).
 * No install scripts run (`--ignore-scripts`); every cache lives under $SPIKE_DIR.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

const here = import.meta.dirname;
const repo = resolve(here, "..", "..", "..");
const work = resolve(
  process.env.SPIKE_DIR ?? join(process.env.TMPDIR ?? "/tmp", "sf-p1-16-mac-spike"),
);
const ELECTRON = "45.4.1";
const ELECTROBUN = "2.0.7";
const runs = Number(process.env.SPIKE_RUNS ?? 7);
/** The last this-many launches also sample idle memory (15 s after the page loads). */
const memoryRuns = Number(process.env.SPIKE_MEMORY_RUNS ?? 3);

const hutchEnv = {
  ...process.env,
  HUTCH_HOME: process.env.HUTCH_HOME ?? join(work, "hutch-home"),
};

function sh(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  const r = spawnSync(cmd, args, { stdio: "inherit", ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} exited ${r.status}`);
}
function out(cmd: string, args: string[]) {
  return spawnSync(cmd, args, { encoding: "utf8" }).stdout ?? "";
}

const electronApp = join(work, "out", "Spike Electron.app");
const electrobunDir = join(work, "electrobun");
const electrobunInner = join(work, "out", "electrobun-inner", "sf-spike-electrobun.app");

function buildElectron() {
  const dir = join(work, "electron");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "spike-electron",
      private: true,
      devDependencies: { electron: ELECTRON },
    }),
  );
  sh("bun", ["install", "--ignore-scripts"], { cwd: dir });
  // The binary download, run explicitly (electron 45 has no postinstall).
  sh("node", [join(dir, "node_modules/electron/install.js")], {
    cwd: dir,
    env: { ...process.env, electron_config_cache: join(work, "cache", "electron") },
  });
  rmSync(electronApp, { recursive: true, force: true });
  mkdirSync(join(work, "out"), { recursive: true });
  cpSync(join(dir, "node_modules/electron/dist/Electron.app"), electronApp, {
    recursive: true,
    verbatimSymlinks: true,
  });
  const appDir = join(electronApp, "Contents/Resources/app");
  mkdirSync(appDir, { recursive: true });
  cpSync(join(here, "electron/main.cjs"), join(appDir, "main.cjs"));
  writeFileSync(join(appDir, "package.json"), JSON.stringify({ name: "spike", main: "main.cjs" }));
  const plist = join(electronApp, "Contents/Info.plist");
  sh("plutil", ["-replace", "CFBundleIdentifier", "-string", "co.agentrail.spike.electron", plist]);
  sh("plutil", ["-replace", "CFBundleName", "-string", "Spike Electron", plist]);
  sh("plutil", [
    "-replace",
    "CFBundleURLTypes",
    "-json",
    JSON.stringify([
      { CFBundleURLName: "co.agentrail.spike", CFBundleURLSchemes: ["agentrail-spike-electron"] },
    ]),
    plist,
  ]);
  sh("codesign", ["--force", "--deep", "--sign", "-", electronApp]);
}

function buildElectrobun() {
  rmSync(join(electrobunDir, "src"), { recursive: true, force: true });
  mkdirSync(electrobunDir, { recursive: true });
  for (const f of ["electrobun.config.ts", "hutch.config.ts", "src"])
    cpSync(join(here, "electrobun", f), join(electrobunDir, f), { recursive: true });
  writeFileSync(
    join(electrobunDir, "package.json"),
    JSON.stringify({
      name: "spike-electrobun",
      private: true,
      type: "module",
      devDependencies: { electrobun: ELECTROBUN },
    }),
  );
  sh("bun", ["install", "--ignore-scripts"], { cwd: electrobunDir });
  sh(
    "node",
    [join(electrobunDir, "node_modules/electrobun/bin/electrobun.cjs"), "build", "--env=stable"],
    {
      cwd: electrobunDir,
      env: hutchEnv,
    },
  );
  // The stable build is a self-extracting wrapper; unpack the real app to time it directly.
  const wrapper = join(electrobunDir, "build/stable-macos-arm64/sf-spike-electrobun.app");
  const res = join(wrapper, "Contents/Resources");
  const archive = readdirSync(res).find((f) => f.endsWith(".tar.zst"));
  if (!archive) throw new Error("no .tar.zst in the Electrobun wrapper");
  const dest = join(work, "out", "electrobun-inner");
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  sh("sh", ["-c", `zstd -dc "${join(res, archive)}" | tar -x -C "${dest}"`]);
}

function sizeOf(path: string) {
  const kb = Number(out("du", ["-sk", path]).split("\t")[0]);
  const zip = join(work, "out", "size.zip");
  rmSync(zip, { force: true });
  sh("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", path, zip]);
  const zkb = Number(out("du", ["-sk", zip]).split("\t")[0]);
  rmSync(zip, { force: true });
  return { onDiskMB: +(kb / 1024).toFixed(1), zipMB: +(zkb / 1024).toFixed(1) };
}

function webkitPids(): Set<number> {
  const pids = new Set<number>();
  for (const line of out("ps", ["-axo", "pid=,comm="]).split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(.*)$/);
    if (m?.[2]?.includes("com.apple.WebKit.")) pids.add(Number(m[1]));
  }
  return pids;
}
function descendants(pid: number): number[] {
  const kids = out("pgrep", ["-P", String(pid)])
    .split("\n")
    .filter(Boolean)
    .map(Number);
  return kids.flatMap((k) => [k, ...descendants(k)]);
}
/** Physical footprint (what Activity Monitor calls Memory) and RSS, summed, in MB. */
function memoryOf(pids: number[]) {
  let footprint = 0;
  let rss = 0;
  const perProcess: Record<string, number> = {};
  for (const pid of pids) {
    const f = out("footprint", ["-f", "bytes", "--noCategories", "-p", String(pid)]);
    const m = f.match(/Footprint:\s+(\d+)\s+B/);
    const bytes = m ? Number(m[1]) : 0;
    footprint += bytes;
    rss += Number(out("ps", ["-o", "rss=", "-p", String(pid)]).trim() || 0) * 1024;
    const name = (
      out("ps", ["-o", "comm=", "-p", String(pid)])
        .trim()
        .split("/")
        .pop() ?? "?"
    ).slice(0, 40);
    perProcess[name] = +((perProcess[name] ?? 0) + bytes / 2 ** 20).toFixed(1);
  }
  return {
    footprintMB: +(footprint / 2 ** 20).toFixed(1),
    rssMB: +(rss / 2 ** 20).toFixed(1),
    perProcess,
  };
}

async function startFactory(): Promise<{ url: string; stop: () => void }> {
  const child = spawn("bun", ["packages/cli/src/bin.ts", "up", "--demo", "--port", "0"], {
    cwd: repo,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const url = await new Promise<string>((ok, fail) => {
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += String(d);
      const m = buf.match(/serving (http:\/\/127\.0\.0\.1:\d+)/);
      if (m?.[1]) ok(m[1]);
    });
    child.once("exit", (code) => fail(new Error(`factory up exited ${code}`)));
  });
  return { url, stop: () => child.kill("SIGTERM") };
}

async function launch(exe: string, url: string, measureMemory: boolean) {
  const report = join(work, "out", "report.jsonl");
  rmSync(report, { force: true });
  const before = webkitPids();
  const t0 = Date.now();
  const child = spawn(exe, [], {
    env: { ...process.env, SPIKE_URL: url, SPIKE_REPORT: report },
    stdio: "ignore",
  });
  const lines = await new Promise<Record<string, unknown>[]>((ok, fail) => {
    const deadline = Date.now() + 30_000;
    const tick = () => {
      const text = existsSync(report) ? readFileSync(report, "utf8") : "";
      const parsed = text
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      if (parsed.some((l) => l.kind === "loaded")) return ok(parsed);
      if (Date.now() > deadline) return fail(new Error(`${exe}: no load within 30 s`));
      setTimeout(tick, 10);
    };
    tick();
  });
  const loaded = lines.find((l) => l.kind === "loaded") as { at: number };
  let memory: ReturnType<typeof memoryOf> | undefined;
  let processes: number | undefined;
  if (measureMemory) {
    await new Promise((r) => setTimeout(r, 15_000));
    const after = webkitPids();
    const xpc = [...after].filter((p) => !before.has(p));
    const pids = [child.pid as number, ...descendants(child.pid as number), ...xpc];
    processes = pids.length;
    memory = memoryOf(pids);
  }
  for (const p of [...descendants(child.pid as number)].reverse()) {
    try {
      process.kill(p, "SIGTERM");
    } catch {}
  }
  child.kill("SIGTERM");
  // Wait for the WebKit helpers this launch started to go away too, so the next launch can't
  // reuse (or be charged for) them.
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const lingering = [...webkitPids()].filter((p) => !before.has(p));
    if (lingering.length === 0 && descendants(child.pid as number).length === 0) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  await new Promise((r) => setTimeout(r, 500));
  return { startMs: loaded.at - t0, memory, processes, lines };
}

function median(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

async function measure() {
  const factory = await startFactory();
  const shells = [
    { name: "electron", exe: join(electronApp, "Contents/MacOS/Electron"), bundle: electronApp },
    {
      name: "electrobun",
      exe: join(electrobunInner, "Contents/MacOS/launcher"),
      bundle: electrobunInner,
      wrapper: join(electrobunDir, "build/stable-macos-arm64/sf-spike-electrobun.app"),
    },
  ];
  const results: Record<string, unknown> = {};
  try {
    for (const s of shells) {
      const size = sizeOf(s.bundle);
      const wrapperSize = s.wrapper ? sizeOf(s.wrapper) : undefined;
      const starts: number[] = [];
      let last: Awaited<ReturnType<typeof launch>> | undefined;
      const idle: NonNullable<Awaited<ReturnType<typeof launch>>["memory"]>[] = [];
      for (let i = 0; i <= runs; i++) {
        last = await launch(s.exe, factory.url, i > runs - memoryRuns);
        starts.push(last.startMs);
        if (last.memory) idle.push(last.memory);
      }
      const [first, ...warm] = starts;
      results[s.name] = {
        size,
        wrapperSize,
        firstStartMs: first,
        warmStartMs: {
          median: median(warm),
          min: Math.min(...warm),
          max: Math.max(...warm),
          runs: warm,
        },
        idleFootprintMB: { median: median(idle.map((m) => m.footprintMB)), samples: idle },
        processes: last?.processes,
        observed: last?.lines.map((l) => l.kind),
      };
      console.log(s.name, JSON.stringify(results[s.name]));
    }
  } finally {
    factory.stop();
  }
  writeFileSync(join(work, "out", "results.json"), `${JSON.stringify(results, null, 2)}\n`);
  console.log(`results: ${join(work, "out", "results.json")}`);
}

const cmd = process.argv[2];
mkdirSync(work, { recursive: true });
if (cmd === "build") {
  buildElectron();
  buildElectrobun();
} else if (cmd === "build:electron") buildElectron();
else if (cmd === "build:electrobun") buildElectrobun();
else if (cmd === "measure") await measure();
else {
  console.error("usage: bun apps/mac/spike/spike.ts build|build:electron|build:electrobun|measure");
  process.exit(2);
}
