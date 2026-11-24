import { spawnSync } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const [root, temp, output] = process.argv.slice(2);
const candidates = {
  buf: "@bufbuild/cel",
  chrome: "cel-js",
  jordan: "@heyjordanparker/cel-js",
  marc: "@marcbachmann/cel-js",
  libdbm: "@libdbm/libcel-ts",
  telo: "@telorun/cel",
  lite: "@sourceregistry/cel-lite",
  vm: "@marvec/cel-vm",
  "npm-wasm": "wasm-cel",
  go: "cel-go WASI",
};

function execute(command, args, options = {}) {
  const { status, stdout, stderr, error, signal } = spawnSync(command, args, {
    cwd: temp,
    timeout: 45_000,
    encoding: "utf8",
    ...options,
  });
  if (status === 0) return { stdout };
  return { error: (error?.message ?? (stderr || signal || `exit ${status}`)).trim().slice(0, 400) };
}

function required(command, args, options) {
  const result = execute(command, args, options);
  if (result.error) throw new Error(`${command}: ${result.error}`);
  return result.stdout;
}

const corpus = join(temp, "corpus.jsonl");
const descriptors = join(temp, "descriptors.bin");
const goSuite = join(temp, "conformance.wasm");
const cases = readFileSync(corpus, "utf8").trimEnd().split("\n").map(JSON.parse);
const names = Object.keys(candidates);
const metrics = {};
const sections = new Map();
const totals = {};
mkdirSync(output, { recursive: true });
mkdirSync(join(output, "cases"), { recursive: true });

for (const [id, pkg] of Object.entries(candidates)) {
  console.error(`Measuring ${pkg}`);
  const entry = id === "go" ? join(temp, "spikes/cel/run-go.ts") : join(temp, `${id}.mjs`);
  let parameters = [corpus, descriptors];
  if (id === "go") {
    parameters = [corpus, goSuite];
  } else {
    const extra = id === "buf" ? 'import { protoSupport } from "./protobuf.mjs";' : "";
    writeFileSync(
      entry,
      `
      import { run } from "./run-candidate.mjs";
      ${extra}
      await run(${JSON.stringify(id)}, () => import(${JSON.stringify(pkg)})${extra ? ", protoSupport" : ""});
    `,
    );
  }
  const casePath = join(output, "cases", `${id}.jsonl`);
  const fd = openSync(casePath, "w");
  const suite = execute(process.execPath, [entry, "suite", ...parameters], {
    stdio: ["ignore", fd, "pipe"],
  });
  closeSync(fd);
  const rows = readFileSync(casePath, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  const count = { pass: 0, fail: 0, unsupported: 0, aborted: cases.length - rows.length };
  for (const row of rows) {
    const key = `${row.suite}/${row.section}`;
    const section = sections.get(key) ?? {};
    const result = section[id] ?? { pass: 0, total: 0 };
    if (row.result === "pass") result.pass++;
    result.total++;
    section[id] = result;
    sections.set(key, section);
    count[row.result]++;
  }
  totals[id] = count;

  const node = execute(process.execPath, [entry, "bench"]);
  const bundleDir = join(temp, "bundle", id);
  const compiled = join(temp, "bin", id);
  const bundle = execute("bun", [
    "build",
    entry,
    "--minify",
    "--target",
    "bun",
    "--outdir",
    bundleDir,
  ]);
  const build = execute("bun", ["build", "--compile", entry, "--outfile", compiled]);
  let smoke = build;
  if (!build.error) {
    if (process.platform === "darwin") required("codesign", ["--force", "--sign", "-", compiled]);
    // The compiled check must succeed with the original Wasm asset unavailable.
    const asset =
      id === "go"
        ? join(temp, "packages/cel/src/cel.wasm.gz")
        : id === "npm-wasm"
          ? join(temp, "node_modules/wasm-cel/main.wasm")
          : undefined;
    if (asset) renameSync(asset, `${asset}.offline`);
    try {
      smoke = execute(compiled, ["smoke"], { cwd: join(temp, "bin") });
    } finally {
      if (asset) renameSync(`${asset}.offline`, asset);
    }
  }
  metrics[id] = {
    package: pkg,
    suiteError: suite.error,
    node: verdict(node),
    compiled: verdict(smoke),
    bundleBytes: bundle.error
      ? null
      : readdirSync(bundleDir)
          .filter((file) => /\.[cm]?js$/.test(file))
          .reduce((sum, file) => sum + statSync(join(bundleDir, file)).size, 0),
    bundleError: bundle.error,
    wasmBytes:
      id === "go"
        ? statSync(join(temp, "factory.wasm")).size
        : id === "npm-wasm"
          ? statSync(join(temp, "node_modules/wasm-cel/main.wasm")).size
          : undefined,
    embeddedGzipBytes:
      id === "go" ? statSync(join(root, "packages/cel/src/cel.wasm.gz")).size : undefined,
    conformanceWasmBytes: id === "go" ? statSync(goSuite).size : undefined,
  };
}

function verdict(run) {
  if (run.error) return { error: run.error };
  try {
    const result = JSON.parse(run.stdout.trim().split("\n").at(-1));
    return {
      ok: Object.values(result.policies).every((value) => typeof value === "number"),
      ...result,
    };
  } catch {
    return { error: "invalid benchmark output" };
  }
}

const denominator = new Map();
for (const { suite, section } of cases) {
  const name = `${suite}/${section}`;
  denominator.set(name, 1 + (denominator.get(name) ?? 0));
}
const results =
  ["section", "total", ...names].join("\t") +
  "\n" +
  [...denominator]
    .map(([section, total]) => {
      const results = sections.get(section);
      return [
        section,
        total,
        ...names.map((id) => {
          const pass = results?.[id]?.pass ?? 0;
          return `${pass}/${total} (${((100 * pass) / total).toFixed(1)}%)`;
        }),
      ].join("\t");
    })
    .join("\n") +
  "\n";
writeFileSync(join(output, "sections.tsv"), results);
writeFileSync(
  join(output, "metrics.json"),
  `${JSON.stringify({ cases: cases.length, totals, metrics }, null, 2)}\n`,
);
if (!metrics.go.node.ok || !metrics.go.compiled.ok || totals.go.aborted !== 0) {
  throw new Error("cel-go failed the runtime smoke test or did not finish conformance");
}
console.log(`Measured ${cases.length} cases. Reports written to ${output}`);
