import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const licenses = join(import.meta.dirname, "licenses");
const read = (file: string) => readFileSync(file, "utf8").trim();

function notices(dir: string, id: string) {
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((f) => f.isFile() && /^(licen[cs]e|notice|copying|patents)(\.(md|txt))?$/i.test(f.name))
    .map((f) => f.name)
    .sort();
  // These npm tarballs omit a standalone license file.
  if (id === "saxes@6.0.0") return read(join(licenses, "saxes-6.0.0.txt"));
  if (id === "pgpass@1.0.5" || id === "pg-types@2.2.0") {
    const text = read(join(dir, "README.md")).split(/^## license\s*$/im)[1];
    if (text?.includes("Permission is hereby granted")) return text.trim();
  }
  if (!files.some((file) => /^(licen[cs]e|copying)/i.test(file)))
    throw new Error(`Missing license for ${id}`);
  return files.map((file) => read(join(dir, file))).join("\n\n");
}

function render(items: Map<string, string>) {
  return [...items.keys()]
    .sort()
    .map((id) => {
      const text = items.get(id);
      if (!text) throw new Error(`Empty license for ${id}`);
      return `===== ${id} =====\n\n${text}\n\n`;
    })
    .join("");
}

/** Use the compiler's actual dependency graph, including nested versions. */
export function cliNotices(root: string, metafile: string) {
  const version = execFileSync("bun", ["--version"], { encoding: "utf8" }).trim();
  const items = new Map<string, string>();
  items.set(`Bun ${version}`, read(join(licenses, `bun-${version}.txt`)));
  const cel = join(root, "packages/cel/licenses");
  for (const file of readdirSync(cel)) items.set(`CEL / ${file}`, read(join(cel, file)));
  const graph = JSON.parse(read(metafile)) as { inputs: Record<string, unknown> };
  const dirs = new Set<string>();
  for (const input of Object.keys(graph.inputs)) {
    const dir = input
      .replaceAll("\\", "/")
      .match(/^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/)?.[0];
    if (dir) dirs.add(resolve(root, dir));
  }
  if (!dirs.size) throw new Error("No bundled dependencies found in compiler metafile");
  for (const dir of dirs) {
    const pkg = JSON.parse(read(join(dir, "package.json")));
    const id = `${pkg.name}@${pkg.version}`;
    items.set(id, notices(dir, id));
  }
  return render(items);
}

/** Go resolves the module cache paths and platform-specific build tags for us. */
export function netNotices(cwd: string, env: NodeJS.ProcessEnv) {
  const go = (...args: string[]) => execFileSync("go", args, { cwd, env, encoding: "utf8" }).trim();
  const items = new Map<string, string>();
  const goroot = go("env", "GOROOT");
  items.set(`Go ${go("env", "GOVERSION")}`, notices(goroot, "Go"));
  const format = "{{with .Module}}{{if not .Main}}{{.Path}}@{{.Version}}\t{{.Dir}}{{end}}{{end}}";
  const deps = go("list", "-deps", "-f", format, "./cmd/factory-net");
  for (const line of new Set(deps.split(/\r?\n/))) {
    const [id, dir] = line.split("\t");
    if (!id || !dir) throw new Error("Missing Go module metadata");
    items.set(id, notices(dir, id));
  }
  return render(items);
}

// The runner image compiles the two binaries in separate build stages.
if (import.meta.main) {
  const meta = process.argv[2];
  process.stdout.write(
    meta ? cliNotices(process.cwd(), meta) : netNotices(process.cwd(), process.env),
  );
}
