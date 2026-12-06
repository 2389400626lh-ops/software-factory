import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
import { run } from "../src/main.ts";
import {
  defaultServiceFs,
  type ExecResult,
  type RunnerServiceIo,
  renderLaunchdPlist,
  runnerService,
  type ServiceFs,
} from "../src/runner-service.ts";
import type { RunnerServiceArgs } from "../src/runner-service-args.ts";

function parse(argv: string[]): RunnerServiceArgs {
  const parsed = parseArgs(["runner", "service", ...argv]);
  if (parsed.command !== "runner-service") throw new Error(JSON.stringify(parsed));
  return parsed.args;
}

function memoryFs(files: Record<string, string> = {}) {
  const store = new Map<string, string | Uint8Array>(Object.entries(files));
  const dirs: string[] = [];
  const fs: ServiceFs = {
    mkdir: async (path) => {
      dirs.push(path);
    },
    write: async (path, data) => {
      store.set(path, data);
    },
    remove: async (path) => {
      store.delete(path);
    },
    exists: async (path) => store.has(path),
    readTail: async (path) => {
      const value = store.get(path);
      return value === undefined ? undefined : String(value);
    },
  };
  return { fs, store, dirs };
}

function harness(
  over: Partial<RunnerServiceIo> = {},
  responses: (program: string, args: readonly string[]) => Partial<ExecResult> = () => ({}),
) {
  const memory = memoryFs();
  const commands: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const io: RunnerServiceIo = {
    platform: "linux",
    homeDir: "/home/dev",
    env: { PATH: "/usr/local/bin:/usr/bin" },
    execPath: "/home/dev/.agentrail/bin/factory",
    user: "dev",
    uid: 501,
    fs: memory.fs,
    exec: async (program, args) => {
      commands.push([program, ...args].join(" "));
      return { code: 0, stdout: "", stderr: "", ...responses(program, args) };
    },
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    ...over,
  };
  return { io, commands, out, err, ...memory };
}

const plistPath = "/Users/dev/Library/LaunchAgents/co.agentrail.factory-runner.plist";
const darwin = {
  platform: "darwin" as const,
  homeDir: "/Users/dev",
  execPath: "/opt/f/bin/factory",
};

describe("factory runner service arguments", () => {
  it("parses install options and routes around the foreground runner parser", () => {
    expect(
      parse([
        "install",
        "--url",
        "https://hosted.example.test",
        "--workspace-dir",
        "/srv/ws",
        "--isolation",
        "native",
        "--dry-run",
        "--json",
      ]),
    ).toEqual({
      op: "install",
      url: "https://hosted.example.test",
      workspaceDir: "/srv/ws",
      isolation: "native",
      dryRun: true,
      json: true,
    });
    expect(parseArgs(["runner", "run"]).command).toBe("runner");
  });

  it("rejects options an operation does not take, bad values and tokens", () => {
    const message = (argv: string[]) => {
      const parsed = parseArgs(["runner", "service", ...argv]);
      return parsed.command === "error" ? parsed.message : parsed.command;
    };
    expect(message(["status", "--url", "https://x.test"])).toContain("not valid");
    expect(message(["install", "--token", "test-token-unused"])).toContain("not valid");
    expect(message(["install", "--isolation", "vm"])).toContain("--isolation expects");
    expect(message(["install", "--url", "ftp://x.test"])).toContain("http(s)");
    expect(message(["install", "--repo-dir", "a\nExecStartPre=evil"])).toContain("control");
    expect(message(["logs", "--lines", "0"])).toContain("--lines");
    expect(message(["restart"])).toContain("expected runner service");
  });

  it("serves service help from the top-level runner help", () => {
    for (const argv of [
      ["runner", "service", "--help"],
      ["runner", "service"],
    ]) {
      const help = run(argv, { cwd: process.cwd() });
      expect(help.code).toBe(0);
      expect(help.stdout).toContain("factory runner service install");
    }
  });
});

describe("macOS launchd", () => {
  it("writes an escaped LaunchAgent with no secrets and bootstraps it", async () => {
    const h = harness({
      ...darwin,
      env: { PATH: "/opt/bin:/usr/bin", FACTORY_RUNNER_TOKEN: "test-token-secret" },
    });
    const code = await runnerService(
      parse([
        "install",
        "--url",
        "https://h.test/?a=1&b=2",
        "--repo-dir",
        "/r/<x>",
        "--isolation",
        "docker",
      ]),
      h.io,
    );
    expect(code).toBe(0);
    const plist = String(h.store.get(plistPath));
    expect(plist).toContain("<string>co.agentrail.factory-runner</string>");
    expect(plist).toContain("<string>/opt/f/bin/factory</string>");
    expect(plist).toContain("<string>runner</string>\n    <string>run</string>");
    expect(plist).toContain("<string>/r/&lt;x&gt;</string>");
    expect(plist).toContain(
      "<key>FACTORY_URL</key>\n    <string>https://h.test/?a=1&amp;b=2</string>",
    );
    expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(plist).toContain("<key>SuccessfulExit</key>\n    <false/>");
    expect(plist).toContain("/Users/dev/Library/Logs/Agentrail/runner.log");
    expect(plist).not.toContain("test-token-secret");
    expect(plist).not.toContain("FACTORY_RUNNER_TOKEN");
    expect(h.commands).toEqual([
      "launchctl bootout gui/501/co.agentrail.factory-runner",
      `launchctl bootstrap gui/501 ${plistPath}`,
    ]);
  });

  it("escapes XML metacharacters in every field", () => {
    const plist = renderLaunchdPlist("l", ["/a&b", `"q'`], [["K", "<v>"]], "/log&");
    expect(plist).toContain("/a&amp;b");
    expect(plist).toContain("&quot;q&apos;");
    expect(plist).toContain("&lt;v&gt;");
  });

  it("starts, stops and uninstalls through launchctl", async () => {
    const h = harness(darwin, (_, args) => (args[0] === "bootout" ? { code: 3 } : {}));
    expect(await runnerService(parse(["start"]), h.io)).toBe(0);
    expect(await runnerService(parse(["stop"]), h.io)).toBe(0);
    h.store.set(plistPath, "x");
    expect(await runnerService(parse(["uninstall"]), h.io)).toBe(0);
    expect(h.commands).toEqual([
      `launchctl bootstrap gui/501 ${plistPath}`,
      "launchctl kickstart gui/501/co.agentrail.factory-runner",
      "launchctl bootout gui/501/co.agentrail.factory-runner",
      "launchctl bootout gui/501/co.agentrail.factory-runner",
    ]);
    expect(h.store.has(plistPath)).toBe(false);
  });

  it("reports status from launchctl print", async () => {
    const running = harness(darwin, () => ({ stdout: "\tstate = running\n\tpid = 42\n" }));
    running.store.set(plistPath, "x");
    expect(await runnerService(parse(["status", "--json"]), running.io)).toBe(0);
    expect(JSON.parse(running.out.join(""))).toMatchObject({ installed: true, running: true });
    const stopped = harness(darwin, () => ({ code: 113 }));
    stopped.store.set(plistPath, "x");
    expect(await runnerService(parse(["status"]), stopped.io)).toBe(1);
    expect(stopped.out.join("")).toContain("installed, not running");
  });
});

describe("Linux systemd", () => {
  const userUnit = "/home/dev/.config/systemd/user/agentrail-runner.service";

  it("installs a user unit and enables it", async () => {
    const h = harness();
    expect(
      await runnerService(
        parse(["install", "--repo-dir", "/work/my repo", "--workspace-dir", "/srv/ws"]),
        h.io,
      ),
    ).toBe(0);
    const unit = String(h.store.get(userUnit));
    expect(unit).toContain(
      'ExecStart=/home/dev/.agentrail/bin/factory runner run --repo-dir "/work/my repo"',
    );
    expect(unit).toContain(
      "Restart=on-failure\nRestartSec=5\nKillSignal=SIGTERM\nTimeoutStopSec=30",
    );
    expect(unit).toContain('Environment="FACTORY_WORKSPACE_DIR=/srv/ws"');
    expect(unit).toContain("EnvironmentFile=-/home/dev/.config/agentrail/runner.env");
    expect(unit).toContain(
      "StandardOutput=append:/home/dev/.local/state/agentrail/logs/runner.log",
    );
    expect(unit).toContain("WantedBy=default.target");
    expect(unit).not.toContain("User=");
    expect(h.commands).toEqual([
      "systemctl --user daemon-reload",
      "systemctl --user enable --now agentrail-runner.service",
    ]);
    expect(h.out.join("")).toContain("enable-linger");
  });

  it("installs a system unit that runs as the invoking user", async () => {
    const h = harness();
    expect(await runnerService(parse(["install", "--system"]), h.io)).toBe(0);
    const unit = String(h.store.get("/etc/systemd/system/agentrail-runner.service"));
    expect(unit).toContain("User=dev");
    expect(unit).toContain("LogsDirectory=agentrail");
    expect(unit).toContain("WantedBy=multi-user.target");
    expect(unit).toContain("StandardOutput=append:/var/log/agentrail/runner.log");
    expect(h.commands).toEqual([
      "systemctl daemon-reload",
      "systemctl enable --now agentrail-runner.service",
    ]);
  });

  it("quotes special characters so a value cannot add directives", async () => {
    const h = harness();
    await runnerService(parse(["install", "--repo-dir", '/x $HOME %h "q"']), h.io);
    const unit = String(h.store.get(userUnit));
    expect(unit).toContain('--repo-dir "/x $$HOME %%h \\"q\\""');
    expect(unit.split("\n").filter((line) => line.startsWith("ExecStart="))).toHaveLength(1);
  });

  it("starts, stops, reports status and uninstalls", async () => {
    const h = harness({}, (_, args) => (args.includes("is-active") ? { stdout: "active\n" } : {}));
    h.store.set(userUnit, "x");
    expect(await runnerService(parse(["start"]), h.io)).toBe(0);
    expect(await runnerService(parse(["stop", "--system"]), h.io)).toBe(0);
    expect(await runnerService(parse(["status"]), h.io)).toBe(0);
    expect(await runnerService(parse(["uninstall"]), h.io)).toBe(0);
    expect(h.commands).toEqual([
      "systemctl --user start agentrail-runner.service",
      "systemctl stop agentrail-runner.service",
      "systemctl --user is-active agentrail-runner.service",
      "systemctl --user disable --now agentrail-runner.service",
      "systemctl --user daemon-reload",
    ]);
    expect(h.store.has(userUnit)).toBe(false);
  });

  it("surfaces a failing systemctl and a missing root for --system", async () => {
    const h = harness({}, () => ({ code: 1, stderr: "Failed to connect to bus" }));
    expect(await runnerService(parse(["start"]), h.io)).toBe(1);
    expect(h.err.join("")).toContain("Failed to connect to bus");
    const denied = harness();
    denied.io.fs = {
      ...denied.fs,
      write: async () => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      },
    };
    expect(await runnerService(parse(["install", "--system"]), denied.io)).toBe(1);
    expect(denied.err.join("")).toContain("sudo");
  });

  it("refuses --system off Linux and install without a compiled binary", async () => {
    expect(await runnerService(parse(["install", "--system"]), harness(darwin).io)).toBe(1);
    const source = harness({ execPath: null });
    expect(await runnerService(parse(["install"]), source.io)).toBe(1);
    expect(source.err.join("")).toContain("compiled factory binary");
    expect(source.commands).toEqual([]);
  });
});

describe("Windows Task Scheduler", () => {
  const windows = {
    platform: "win32" as const,
    homeDir: "C:\\Users\\Dev",
    env: { LOCALAPPDATA: "C:\\Users\\Dev\\AppData\\Local", PATH: "C:\\Windows" },
    execPath: "C:\\Program Files\\Agentrail\\bin\\factory.exe",
    user: "DEV\\dev",
  };
  const base = "C:\\Users\\Dev\\AppData\\Local\\Agentrail";

  it("writes a launcher and a restarting logon task, then runs it", async () => {
    const h = harness(windows);
    expect(
      await runnerService(
        parse(["install", "--url", "https://h.test", "--repo-dir", "D:\\repos\\app"]),
        h.io,
      ),
    ).toBe(0);
    const launcher = String(h.store.get(`${base}\\runner-service.cmd`));
    expect(launcher).toContain('set "FACTORY_URL=https://h.test"');
    expect(launcher).toContain(
      '"C:\\Program Files\\Agentrail\\bin\\factory.exe" "runner" "run" "--repo-dir" "D:\\repos\\app" >> "C:\\Users\\Dev\\AppData\\Local\\Agentrail\\logs\\runner.log" 2>&1',
    );
    const xml = h.store.get(`${base}\\runner-task.xml`) as Uint8Array;
    expect([xml[0], xml[1]]).toEqual([0xff, 0xfe]);
    const text = Buffer.from(xml.slice(2)).toString("utf16le");
    expect(text).toContain("<LogonTrigger>");
    expect(text).toContain("<RestartOnFailure>");
    expect(text).toContain("<UserId>DEV\\dev</UserId>");
    expect(text).toContain(`/d /s /c ""${base}\\runner-service.cmd""`.replace(/"/g, "&quot;"));
    expect(h.commands).toEqual([
      `schtasks.exe /Create /TN AgentrailFactoryRunner /XML ${base}\\runner-task.xml /F`,
      "schtasks.exe /Run /TN AgentrailFactoryRunner",
    ]);
  });

  it("starts, stops, reads status and uninstalls the task", async () => {
    const h = harness(windows, (_, args) =>
      args[0] === "/Query"
        ? { stdout: "TaskName: \\AgentrailFactoryRunner\r\nStatus:   Running\r\n" }
        : {},
    );
    expect(await runnerService(parse(["start"]), h.io)).toBe(0);
    expect(await runnerService(parse(["stop"]), h.io)).toBe(0);
    h.out.length = 0;
    expect(await runnerService(parse(["status", "--json"]), h.io)).toBe(0);
    expect(JSON.parse(h.out.join(""))).toMatchObject({ installed: true, running: true });
    h.store.set(`${base}\\runner-task.xml`, "x");
    expect(await runnerService(parse(["uninstall"]), h.io)).toBe(0);
    expect(h.commands).toEqual([
      "schtasks.exe /Run /TN AgentrailFactoryRunner",
      "schtasks.exe /End /TN AgentrailFactoryRunner",
      "schtasks.exe /Query /TN AgentrailFactoryRunner /FO LIST /V",
      "schtasks.exe /End /TN AgentrailFactoryRunner",
      "schtasks.exe /Delete /TN AgentrailFactoryRunner /F",
    ]);
    expect(h.store.has(`${base}\\runner-task.xml`)).toBe(false);
  });

  it("rejects a quote in a path instead of breaking out of the launcher", async () => {
    const h = harness(windows);
    expect(await runnerService(parse(["install", "--repo-dir", 'C:\\a" & calc & "']), h.io)).toBe(
      1,
    );
    expect(h.commands).toEqual([]);
  });
});

describe("dry run, logs and the real file system", () => {
  it("--dry-run prints the unit and commands without writing or running", async () => {
    const h = harness();
    expect(await runnerService(parse(["install", "--dry-run"]), h.io)).toBe(0);
    expect(h.store.size).toBe(0);
    expect(h.commands).toEqual([]);
    const text = h.out.join("");
    expect(text).toContain("[Service]");
    expect(text).toContain("$ systemctl --user enable --now agentrail-runner.service");

    const json = harness(darwin);
    expect(await runnerService(parse(["install", "--dry-run", "--json"]), json.io)).toBe(0);
    const report = JSON.parse(json.out.join(""));
    expect(report.dryRun).toBe(true);
    expect(report.steps.some((step: { kind: string }) => step.kind === "write")).toBe(true);
    expect(json.commands).toEqual([]);
    expect(json.store.size).toBe(0);

    const stop = harness();
    expect(await runnerService(parse(["stop", "--dry-run"]), stop.io)).toBe(0);
    expect(stop.commands).toEqual([]);
  });

  it("prints the last lines of the log and fails when there is none", async () => {
    const h = harness();
    const log = "/home/dev/.local/state/agentrail/logs/runner.log";
    expect(await runnerService(parse(["logs"]), h.io)).toBe(1);
    h.store.set(log, `${Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join("\n")}\n`);
    expect(await runnerService(parse(["logs"]), h.io)).toBe(0);
    const lines = h.out.join("").trimEnd().split("\n");
    expect(lines).toHaveLength(50);
    expect(lines[0]).toBe("line 31");
    h.out.length = 0;
    expect(await runnerService(parse(["logs", "--lines", "2", "--json"]), h.io)).toBe(0);
    expect(JSON.parse(h.out.join("")).lines).toEqual(["line 79", "line 80"]);
  });

  it("reads the tail of a real file and tolerates a missing one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "svc-"));
    try {
      const file = join(dir, "runner.log");
      expect(await defaultServiceFs.readTail(file, 100)).toBeUndefined();
      await defaultServiceFs.write(file, `${"a".repeat(500)}\nlast\n`);
      expect(await defaultServiceFs.readTail(file, 10)).toBe("aaaa\nlast\n");
      expect(await readFile(file, "utf8")).toContain("last");
      await defaultServiceFs.remove(file);
      expect(await defaultServiceFs.exists(file)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
