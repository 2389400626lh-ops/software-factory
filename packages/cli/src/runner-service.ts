import { execFile } from "node:child_process";
import { access, mkdir, open, rm, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { posix, win32 } from "node:path";
import type { RunnerServiceArgs } from "./runner-service-args.ts";

export const SERVICE_LABEL = "co.agentrail.factory-runner";
export const SYSTEMD_UNIT = "agentrail-runner.service";
export const WINDOWS_TASK = "AgentrailFactoryRunner";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type ServiceExec = (program: string, args: readonly string[]) => Promise<ExecResult>;

export interface ServiceFs {
  mkdir(path: string): Promise<void>;
  write(path: string, data: string | Uint8Array): Promise<void>;
  remove(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  /** The last `maxBytes` of a file, or undefined when it does not exist. */
  readTail(path: string, maxBytes: number): Promise<string | undefined>;
}

export interface RunnerServiceIo {
  out: (text: string) => void;
  err: (text: string) => void;
  /** The compiled factory binary the service runs, or null when running from source. */
  execPath: string | null;
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  user?: string;
  uid?: number;
  exec?: ServiceExec;
  fs?: ServiceFs;
}

export const defaultServiceExec: ServiceExec = (program, args) =>
  new Promise((resolve) => {
    execFile(
      program,
      [...args],
      { encoding: "utf8", windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 127) : 0;
        resolve({ code, stdout, stderr: stderr || (error && code === 127 ? error.message : "") });
      },
    );
  });

export const defaultServiceFs: ServiceFs = {
  mkdir: async (path) => {
    await mkdir(path, { recursive: true });
  },
  write: (path, data) => writeFile(path, data),
  remove: (path) => rm(path, { force: true }),
  exists: async (path) => {
    try {
      await access(path);
      return true;
    } catch {
      return false;
    }
  },
  readTail: async (path, maxBytes) => {
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(path, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, maxBytes);
      const buffer = Buffer.alloc(length);
      if (length > 0) await handle.read(buffer, 0, length, size - length);
      return buffer.toString("utf8");
    } finally {
      await handle.close();
    }
  },
};

export type Step =
  | { kind: "mkdir"; path: string }
  | { kind: "write"; path: string; content: string; encoding?: "utf16le" }
  | { kind: "remove"; path: string }
  | { kind: "exec"; program: string; args: string[]; ignoreFailure?: boolean };

interface ServiceConfig {
  platform: "darwin" | "linux" | "win32";
  system: boolean;
  execPath: string;
  runArgs: string[];
  environment: Array<[string, string]>;
  home: string;
  user: string;
  uid: number;
  env: NodeJS.ProcessEnv;
}

interface Adapter {
  manager: string;
  definitionPath: string;
  logPath: string;
  notes: string[];
  install: Step[];
  uninstall: Step[];
  start: Step[];
  stop: Step[];
  status: { program: string; args: string[] };
  interpret(
    result: ExecResult,
    definitionExists: boolean,
  ): { installed: boolean; running: boolean };
}

const xml = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

function systemdWord(value: string): string {
  if (/^[A-Za-z0-9_@+=:,./-]+$/.test(value)) return value;
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "$$$$")
    .replace(/%/g, "%%");
  return `"${escaped}"`;
}

function systemdEnvironment([name, value]: [string, string]): string {
  const escaped = `${name}=${value}`
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/%/g, "%%");
  return `Environment="${escaped}"`;
}

export function renderLaunchdPlist(
  label: string,
  program: readonly string[],
  environment: ReadonlyArray<[string, string]>,
  logPath: string,
): string {
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  <string>${xml(label)}</string>`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...program.map((word) => `    <string>${xml(word)}</string>`),
    `  </array>`,
    `  <key>RunAtLoad</key>`,
    `  <true/>`,
    `  <key>KeepAlive</key>`,
    `  <dict>`,
    `    <key>SuccessfulExit</key>`,
    `    <false/>`,
    `  </dict>`,
    `  <key>ThrottleInterval</key>`,
    `  <integer>5</integer>`,
    `  <key>StandardOutPath</key>`,
    `  <string>${xml(logPath)}</string>`,
    `  <key>StandardErrorPath</key>`,
    `  <string>${xml(logPath)}</string>`,
    `  <key>EnvironmentVariables</key>`,
    `  <dict>`,
    ...environment.flatMap(([name, value]) => [
      `    <key>${xml(name)}</key>`,
      `    <string>${xml(value)}</string>`,
    ]),
    `  </dict>`,
    `</dict>`,
    `</plist>`,
    ``,
  ];
  return lines.join("\n");
}

export function renderSystemdUnit(options: {
  program: readonly string[];
  environment: ReadonlyArray<[string, string]>;
  logPath: string;
  environmentFile: string;
  system: boolean;
  user: string;
}): string {
  const { program, environment, logPath, environmentFile, system, user } = options;
  return `${[
    `[Unit]`,
    `Description=Agentrail factory runner`,
    ...(system ? [`After=network-online.target`, `Wants=network-online.target`] : []),
    ``,
    `[Service]`,
    `Type=simple`,
    `ExecStart=${program.map(systemdWord).join(" ")}`,
    `Restart=on-failure`,
    `RestartSec=5`,
    `KillSignal=SIGTERM`,
    `TimeoutStopSec=30`,
    ...environment.map(systemdEnvironment),
    `EnvironmentFile=-${systemdWord(environmentFile)}`,
    `StandardOutput=append:${logPath}`,
    `StandardError=append:${logPath}`,
    ...(system ? [`User=${user}`, `LogsDirectory=agentrail`] : []),
    ``,
    `[Install]`,
    `WantedBy=${system ? "multi-user.target" : "default.target"}`,
  ].join("\n")}\n`;
}

function cmdValue(value: string): string {
  if (/["\r\n\0]/.test(value)) throw new Error(`unsupported character in Windows value: ${value}`);
  return value.replace(/%/g, "%%");
}

export function renderWindowsLauncher(
  program: readonly string[],
  environment: ReadonlyArray<[string, string]>,
  logPath: string,
): string {
  const quoted = program.map((word) => `"${cmdValue(word)}"`).join(" ");
  return `${[
    `@echo off`,
    `rem Generated by "factory runner service install". Holds no secrets.`,
    ...environment.map(([name, value]) => `set "${name}=${cmdValue(value)}"`),
    `${quoted} >> "${cmdValue(logPath)}" 2>&1`,
    `exit /b %ERRORLEVEL%`,
  ].join("\r\n")}\r\n`;
}

export function renderWindowsTaskXml(launcherPath: string, user: string): string {
  return `${[
    `<?xml version="1.0" encoding="UTF-16"?>`,
    `<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">`,
    `  <RegistrationInfo>`,
    `    <Description>Agentrail factory runner</Description>`,
    `  </RegistrationInfo>`,
    `  <Triggers>`,
    `    <LogonTrigger>`,
    `      <Enabled>true</Enabled>`,
    ...(user ? [`      <UserId>${xml(user)}</UserId>`] : []),
    `    </LogonTrigger>`,
    `  </Triggers>`,
    `  <Principals>`,
    `    <Principal id="Author">`,
    `      <LogonType>InteractiveToken</LogonType>`,
    `      <RunLevel>LeastPrivilege</RunLevel>`,
    `    </Principal>`,
    `  </Principals>`,
    `  <Settings>`,
    `    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>`,
    `    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>`,
    `    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>`,
    `    <StartWhenAvailable>true</StartWhenAvailable>`,
    `    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>`,
    `    <Hidden>true</Hidden>`,
    `    <RestartOnFailure>`,
    `      <Interval>PT1M</Interval>`,
    `      <Count>999</Count>`,
    `    </RestartOnFailure>`,
    `  </Settings>`,
    `  <Actions Context="Author">`,
    `    <Exec>`,
    `      <Command>cmd.exe</Command>`,
    `      <Arguments>${xml(`/d /s /c ""${launcherPath}""`)}</Arguments>`,
    `    </Exec>`,
    `  </Actions>`,
    `</Task>`,
  ].join("\r\n")}\r\n`;
}

function runArguments(args: RunnerServiceArgs): string[] {
  return [
    "runner",
    "run",
    ...(args.repoDir ? ["--repo-dir", args.repoDir] : []),
    ...(args.isolation ? ["--isolation", args.isolation] : []),
  ];
}

function environmentFor(
  args: RunnerServiceArgs,
  env: NodeJS.ProcessEnv,
  workspaceDir: string | undefined,
): Array<[string, string]> {
  // Only non-secret configuration is written into a service definition.
  const result: Array<[string, string]> = [];
  if (env.PATH) result.push(["PATH", env.PATH]);
  if (args.url) result.push(["FACTORY_URL", args.url]);
  if (workspaceDir) result.push(["FACTORY_WORKSPACE_DIR", workspaceDir]);
  return result;
}

function launchdAdapter(config: ServiceConfig, plist: string): Adapter {
  const { home, uid } = config;
  const definitionPath = posix.join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
  const logPath = posix.join(home, "Library", "Logs", "Agentrail", "runner.log");
  const domain = `gui/${uid}`;
  const target = `${domain}/${SERVICE_LABEL}`;
  const launchctl = (...rest: string[]) => ["launchctl", ...rest] as const;
  const exec = (command: readonly string[], ignoreFailure = false): Step => ({
    kind: "exec",
    program: command[0] as string,
    args: command.slice(1),
    ...(ignoreFailure && { ignoreFailure }),
  });
  return {
    manager: "launchd",
    definitionPath,
    logPath,
    notes: [],
    install: [
      { kind: "mkdir", path: posix.dirname(definitionPath) },
      { kind: "mkdir", path: posix.dirname(logPath) },
      { kind: "write", path: definitionPath, content: plist },
      exec(launchctl("bootout", target), true),
      exec(launchctl("bootstrap", domain, definitionPath)),
    ],
    uninstall: [exec(launchctl("bootout", target), true), { kind: "remove", path: definitionPath }],
    start: [
      exec(launchctl("bootstrap", domain, definitionPath), true),
      exec(launchctl("kickstart", target)),
    ],
    stop: [exec(launchctl("bootout", target), true)],
    status: { program: "launchctl", args: ["print", target] },
    interpret: (result, definitionExists) => ({
      installed: definitionExists,
      running: result.code === 0 && /\bstate = running\b/.test(result.stdout),
    }),
  };
}

function systemdAdapter(config: ServiceConfig, unit: string): Adapter {
  const { home, system } = config;
  const definitionPath = system
    ? posix.join("/etc/systemd/system", SYSTEMD_UNIT)
    : posix.join(home, ".config", "systemd", "user", SYSTEMD_UNIT);
  const logPath = system
    ? "/var/log/agentrail/runner.log"
    : posix.join(home, ".local", "state", "agentrail", "logs", "runner.log");
  const scope = system ? [] : ["--user"];
  const systemctl = (ignoreFailure: boolean, ...rest: string[]): Step => ({
    kind: "exec",
    program: "systemctl",
    args: [...scope, ...rest],
    ...(ignoreFailure && { ignoreFailure }),
  });
  return {
    manager: system ? "systemd (system)" : "systemd (user)",
    definitionPath,
    logPath,
    notes: system ? [] : ["To keep it running after you log out: loginctl enable-linger $USER"],
    install: [
      { kind: "mkdir", path: posix.dirname(definitionPath) },
      ...(system ? [] : [{ kind: "mkdir", path: posix.dirname(logPath) } as const]),
      { kind: "write", path: definitionPath, content: unit },
      systemctl(false, "daemon-reload"),
      systemctl(false, "enable", "--now", SYSTEMD_UNIT),
    ],
    uninstall: [
      systemctl(true, "disable", "--now", SYSTEMD_UNIT),
      { kind: "remove", path: definitionPath },
      systemctl(true, "daemon-reload"),
    ],
    start: [systemctl(false, "start", SYSTEMD_UNIT)],
    stop: [systemctl(false, "stop", SYSTEMD_UNIT)],
    status: { program: "systemctl", args: [...scope, "is-active", SYSTEMD_UNIT] },
    interpret: (result, definitionExists) => ({
      installed: definitionExists,
      running: result.stdout.trim() === "active",
    }),
  };
}

function windowsAdapter(config: ServiceConfig, launcher: string, taskXml: string): Adapter {
  const { env, home } = config;
  const base = win32.join(env.LOCALAPPDATA || win32.join(home, "AppData", "Local"), "Agentrail");
  const launcherPath = win32.join(base, "runner-service.cmd");
  const definitionPath = win32.join(base, "runner-task.xml");
  const logPath = win32.join(base, "logs", "runner.log");
  const schtasks = (ignoreFailure: boolean, ...rest: string[]): Step => ({
    kind: "exec",
    program: "schtasks.exe",
    args: rest,
    ...(ignoreFailure && { ignoreFailure }),
  });
  return {
    manager: "Task Scheduler",
    definitionPath,
    logPath,
    notes: [],
    install: [
      { kind: "mkdir", path: base },
      { kind: "mkdir", path: win32.dirname(logPath) },
      { kind: "write", path: launcherPath, content: launcher },
      { kind: "write", path: definitionPath, content: taskXml, encoding: "utf16le" },
      schtasks(false, "/Create", "/TN", WINDOWS_TASK, "/XML", definitionPath, "/F"),
      schtasks(false, "/Run", "/TN", WINDOWS_TASK),
    ],
    uninstall: [
      schtasks(true, "/End", "/TN", WINDOWS_TASK),
      schtasks(true, "/Delete", "/TN", WINDOWS_TASK, "/F"),
      { kind: "remove", path: definitionPath },
      { kind: "remove", path: launcherPath },
    ],
    start: [schtasks(false, "/Run", "/TN", WINDOWS_TASK)],
    stop: [schtasks(false, "/End", "/TN", WINDOWS_TASK)],
    status: { program: "schtasks.exe", args: ["/Query", "/TN", WINDOWS_TASK, "/FO", "LIST", "/V"] },
    interpret: (result) => ({
      installed: result.code === 0,
      running: result.code === 0 && /^\s*Status:\s*Running\s*$/im.test(result.stdout),
    }),
  };
}

type Built = { ok: true; adapter: Adapter } | { ok: false; error: string };

export function buildAdapter(args: RunnerServiceArgs, io: RunnerServiceIo): Built {
  const platform = io.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") {
    return { ok: false, error: `runner service is not supported on ${platform}` };
  }
  if (args.system && platform !== "linux") {
    return { ok: false, error: "--system is only supported on Linux" };
  }
  const env = io.env ?? process.env;
  const home = io.homeDir ?? (platform === "win32" ? env.USERPROFILE : undefined) ?? homedir();
  const needsBinary = args.op === "install";
  if (needsBinary && !io.execPath) {
    return {
      ok: false,
      error: "runner service install needs the compiled factory binary; install it first",
    };
  }
  const path = platform === "win32" ? win32 : posix;
  if (needsBinary && io.execPath && !path.isAbsolute(io.execPath)) {
    return { ok: false, error: "the factory binary path must be absolute" };
  }
  const config: ServiceConfig = {
    platform,
    system: args.system === true,
    execPath: io.execPath ?? "factory",
    runArgs: runArguments(args),
    environment: environmentFor(
      args,
      env,
      args.workspaceDir ? path.resolve(args.workspaceDir) : undefined,
    ),
    home,
    user: io.user ?? userInfo().username,
    uid: io.uid ?? process.getuid?.() ?? 501,
    env,
  };
  const program = [config.execPath, ...config.runArgs];
  try {
    if (platform === "darwin") {
      const logPath = posix.join(home, "Library", "Logs", "Agentrail", "runner.log");
      const plist = renderLaunchdPlist(SERVICE_LABEL, program, config.environment, logPath);
      return { ok: true, adapter: launchdAdapter(config, plist) };
    }
    if (platform === "linux") {
      const logPath = config.system
        ? "/var/log/agentrail/runner.log"
        : posix.join(home, ".local", "state", "agentrail", "logs", "runner.log");
      const unit = renderSystemdUnit({
        program,
        environment: config.environment,
        logPath,
        environmentFile: config.system
          ? "/etc/agentrail/runner.env"
          : posix.join(home, ".config", "agentrail", "runner.env"),
        system: config.system,
        user: config.user,
      });
      return { ok: true, adapter: systemdAdapter(config, unit) };
    }
    const base = win32.join(env.LOCALAPPDATA || win32.join(home, "AppData", "Local"), "Agentrail");
    const launcherPath = win32.join(base, "runner-service.cmd");
    const logPath = win32.join(base, "logs", "runner.log");
    const launcher = renderWindowsLauncher(program, config.environment, logPath);
    const taskXml = renderWindowsTaskXml(launcherPath, config.user);
    return { ok: true, adapter: windowsAdapter(config, launcher, taskXml) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function describeStep(step: Step): string {
  switch (step.kind) {
    case "mkdir":
      return `# mkdir ${step.path}`;
    case "remove":
      return `# remove ${step.path}`;
    case "write":
      return `# write ${step.path}\n${step.content.replace(/\s+$/, "")}`;
    case "exec":
      return `$ ${[step.program, ...step.args].join(" ")}`;
  }
}

function plannedSteps(args: RunnerServiceArgs, adapter: Adapter): Step[] {
  if (args.op === "install") return adapter.install;
  if (args.op === "uninstall") return adapter.uninstall;
  if (args.op === "start") return adapter.start;
  if (args.op === "stop") return adapter.stop;
  return [];
}

const pastTense = {
  install: "installed",
  uninstall: "uninstalled",
  start: "started",
  stop: "stopped",
} as const;

/** Runs `factory runner service <op>`; returns the process exit code. */
export async function runnerService(args: RunnerServiceArgs, io: RunnerServiceIo): Promise<number> {
  const fs = io.fs ?? defaultServiceFs;
  const exec = io.exec ?? defaultServiceExec;
  const fail = (message: string) => {
    if (args.json) io.out(`${JSON.stringify({ ok: false, op: args.op, error: message })}\n`);
    else io.err(`factory: ${message}\n`);
    return 1;
  };
  const built = buildAdapter(args, io);
  if (!built.ok) return fail(built.error);
  const { adapter } = built;
  const platform = io.platform ?? process.platform;

  if (args.op === "logs") {
    const lines = args.lines ?? 50;
    let text: string | undefined;
    try {
      text = await fs.readTail(adapter.logPath, Math.max(64 * 1024, lines * 4096));
    } catch (error) {
      return fail(`cannot read ${adapter.logPath}: ${(error as Error).message}`);
    }
    if (text === undefined) return fail(`no runner log yet at ${adapter.logPath}`);
    const tail = text.split(/\r?\n/);
    if (tail.at(-1) === "") tail.pop();
    const selected = tail.slice(-lines);
    if (args.json) {
      io.out(
        `${JSON.stringify({ ok: true, op: "logs", logPath: adapter.logPath, lines: selected })}\n`,
      );
    } else if (selected.length) io.out(`${selected.join("\n")}\n`);
    return 0;
  }

  if (args.op === "status") {
    const result = await exec(adapter.status.program, adapter.status.args);
    const definitionExists = await fs.exists(adapter.definitionPath);
    const { installed, running } = adapter.interpret(result, definitionExists);
    if (args.json) {
      io.out(
        `${JSON.stringify({
          ok: true,
          op: "status",
          platform,
          manager: adapter.manager,
          installed,
          running,
          definitionPath: adapter.definitionPath,
          logPath: adapter.logPath,
        })}\n`,
      );
    } else {
      io.out(
        `${installed ? (running ? "running" : "installed, not running") : "not installed"} (${adapter.manager})\n`,
      );
      if (installed) io.out(`definition: ${adapter.definitionPath}\nlogs: ${adapter.logPath}\n`);
    }
    return running ? 0 : 1;
  }

  const steps = plannedSteps(args, adapter);
  if (args.dryRun) {
    if (args.json) {
      io.out(
        `${JSON.stringify({
          ok: true,
          op: args.op,
          dryRun: true,
          platform,
          manager: adapter.manager,
          definitionPath: adapter.definitionPath,
          logPath: adapter.logPath,
          steps,
        })}\n`,
      );
    } else io.out(`${steps.map(describeStep).join("\n")}\n`);
    return 0;
  }

  for (const step of steps) {
    try {
      if (step.kind === "mkdir") await fs.mkdir(step.path);
      else if (step.kind === "remove") await fs.remove(step.path);
      else if (step.kind === "write") {
        await fs.write(
          step.path,
          step.encoding === "utf16le"
            ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(step.content, "utf16le")])
            : step.content,
        );
      } else {
        const result = await exec(step.program, step.args);
        if (result.code !== 0 && !step.ignoreFailure) {
          const detail = (result.stderr || result.stdout).trim();
          return fail(
            `${[step.program, ...step.args].join(" ")} failed (exit ${result.code})${detail ? `: ${detail}` : ""}`,
          );
        }
      }
    } catch (error) {
      const target = step.kind === "exec" ? step.program : step.path;
      const hint =
        (error as NodeJS.ErrnoException).code === "EACCES" && args.system
          ? " (--system needs root; rerun with sudo)"
          : "";
      return fail(`${step.kind} ${target} failed: ${(error as Error).message}${hint}`);
    }
  }

  const op = args.op;
  if (args.json) {
    io.out(
      `${JSON.stringify({
        ok: true,
        op,
        platform,
        manager: adapter.manager,
        definitionPath: adapter.definitionPath,
        logPath: adapter.logPath,
      })}\n`,
    );
  } else {
    io.out(`Runner service ${pastTense[op]} (${adapter.manager}).\n`);
    if (op === "install") {
      io.out(`definition: ${adapter.definitionPath}\nlogs: ${adapter.logPath}\n`);
      io.out(
        "The service holds no token. It needs stored runner credentials (or FACTORY_RUNNER_TOKEN from the Linux environment file).\n",
      );
      for (const note of adapter.notes) io.out(`${note}\n`);
    }
  }
  return 0;
}
