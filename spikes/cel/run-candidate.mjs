import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { adapter, celType, Unsupported, variablesOf } from "./adapters.mjs";

function readValue(value, impl) {
  if (!value) throw new Unsupported("unknown/error binding");
  if ("boolValue" in value) return value.boolValue;
  if ("stringValue" in value) return value.stringValue;
  if ("nullValue" in value) return null;
  if ("int64Value" in value) return (impl.int ?? BigInt)(value.int64Value);
  if ("uint64Value" in value) return (impl.uint ?? impl.int ?? BigInt)(BigInt(value.uint64Value));
  if ("doubleValue" in value) return (impl.double ?? Number)(Number(value.doubleValue));
  if ("bytesValue" in value) return new Uint8Array(Buffer.from(value.bytesValue, "base64"));
  if ("listValue" in value) return (value.listValue.values ?? []).map((v) => readValue(v, impl));
  if ("mapValue" in value) {
    return new Map(
      (value.mapValue.entries ?? []).map(({ key, value }) => [
        readValue(key, impl),
        readValue(value, impl),
      ]),
    );
  }
  if ("objectValue" in value && impl.readObject) return impl.readObject(value.objectValue);
  throw new Unsupported(`binding type ${Object.keys(value).join(",")}`);
}

function matches(value, expected, impl) {
  const actual = impl.unwrap ? impl.unwrap(value) : value;
  if ("nullValue" in expected) return actual === null;
  if ("boolValue" in expected) return actual === expected.boolValue;
  if ("stringValue" in expected) return actual === expected.stringValue;
  if ("int64Value" in expected || "uint64Value" in expected) {
    const integer = expected.int64Value ?? expected.uint64Value;
    if (impl.untypedNumbers && typeof actual === "number" && Number.isSafeInteger(actual)) {
      return BigInt(actual) === BigInt(integer);
    }
    return "int64Value" in expected ? actual === BigInt(integer) : actual?.uint64Value === integer;
  }
  if ("doubleValue" in expected) {
    const number = Number(expected.doubleValue);
    return actual === number || (Number.isNaN(number) && Number.isNaN(actual));
  }
  if ("bytesValue" in expected) {
    return (
      actual instanceof Uint8Array &&
      Buffer.from(actual).equals(Buffer.from(expected.bytesValue, "base64"))
    );
  }
  if ("listValue" in expected) {
    const list = expected.listValue.values ?? [];
    return (
      Array.isArray(actual) &&
      actual.length === list.length &&
      list.every((entry, i) => matches(actual[i], entry, impl))
    );
  }
  if ("mapValue" in expected) {
    if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
    const entries =
      actual instanceof Map || actual[Symbol.iterator] ? [...actual] : Object.entries(actual);
    const wanted = expected.mapValue.entries ?? [];
    return (
      entries.length === wanted.length &&
      wanted.every(({ key, value }) =>
        entries.some(([k, v]) => matches(k, key, impl) && matches(v, value, impl)),
      )
    );
  }
  if ("objectValue" in expected && actual instanceof Date) {
    // Compare at native Date precision only when the expected timestamp is that precise.
    const timestamp = expected.objectValue.value;
    return (
      typeof timestamp === "string" &&
      !/\.\d{3}\d+[Z+-]/.test(timestamp) &&
      actual.valueOf() === Date.parse(timestamp)
    );
  }
  return isDeepStrictEqual(actual, expected);
}

function canonicalType(type) {
  return type
    ?.replace(/\s/g, "")
    .replaceAll("(", "<")
    .replaceAll(")", ">")
    .replace(/\bnull\b/g, "null_type")
    .replace(/^list$/, "list<dyn>")
    .replace(/^map$/, "map<dyn,dyn>");
}

async function runCase(item, impl) {
  const { suite, test } = item;
  if (test.disableMacros) throw new Unsupported("macro switch unwired");
  if (test.unknown || test.anyUnknowns) throw new Unsupported("unknown-result matcher");
  const program = await impl.prepare(test.expr, variablesOf(test), {
    suite,
    container: test.container,
    skipCheck: test.disableCheck,
  });
  try {
    if (test.typedResult) {
      const expectedType = celType(test.typedResult.deducedType);
      if (!program.outputType) throw new Unsupported("checked output type unavailable");
      if (canonicalType(program.outputType) !== expectedType) return "checked output type";
    }
    if (test.checkOnly) return "";
    const bindings = Object.fromEntries(
      Object.entries(test.bindings ?? {}).map(([key, binding]) => [
        key,
        readValue(binding.value, impl),
      ]),
    );
    const expectsError = Boolean(test.evalError || test.anyEvalErrors);
    let value;
    try {
      value = await program.eval(bindings);
    } catch (error) {
      if (expectsError) return "";
      throw error;
    }
    if (expectsError) return "evaluation succeeded, wanted an error";
    const expected = test.value ?? test.typedResult?.result ?? { boolValue: true };
    return matches(value, expected, impl) ? "" : "result";
  } finally {
    program.dispose?.();
  }
}

export async function run(id, load, extras) {
  const [mode, corpus, descriptors] = process.argv.slice(2);
  const start = performance.now();
  const api = await load();
  const impl = adapter(id, api, extras?.(descriptors) ?? {});
  if (mode === "suite") {
    for (const line of readFileSync(corpus, "utf8").trimEnd().split("\n")) {
      const item = JSON.parse(line);
      let result;
      let detail;
      try {
        detail = await runCase(item, impl);
        result = detail ? "fail" : "pass";
      } catch (error) {
        result = error instanceof Unsupported ? "unsupported" : "fail";
        detail = String(error?.message ?? error).slice(0, 150);
      }
      console.log(
        JSON.stringify({
          suite: item.suite,
          section: item.section,
          name: item.test.name,
          result,
          detail,
        }),
      );
    }
    return;
  }
  const metrics = await benchmark(impl, start);
  if (mode === "bench") metrics.typing = await typing(impl);
  console.log(JSON.stringify(metrics));
}

export const examples = [
  {
    expr: "change.paths.exists(p, p.startsWith('infra/')) && change.lines_changed > 400",
    vars: { change: { paths: ["string"], lines_changed: "int" } },
    bindings: { change: { paths: ["README.md", "infra/main.go"], lines_changed: 410 } },
    want: true,
  },
  {
    expr: "ci95.lower >= 1.0 + params.min_effect",
    vars: { ci95: { lower: "double" }, params: { min_effect: "double" } },
    bindings: { ci95: { lower: 1.1 }, params: { min_effect: 0.05 } },
    want: true,
  },
  {
    expr: "risk.tier == 'high' ? 'two' : 'one'",
    vars: { risk: { tier: "string" } },
    bindings: { risk: { tier: "high" } },
    want: "two",
  },
];

function activation(value, type, impl) {
  if (typeof type === "object" && !Array.isArray(type)) {
    return Object.fromEntries(
      Object.entries(type).map(([key, field]) => [key, activation(value[key], field, impl)]),
    );
  }
  if (type === "int") return (impl.int ?? BigInt)(value);
  if (type === "double") return (impl.double ?? Number)(value);
  return value;
}

export async function benchmark(impl, start) {
  const metrics = { loadMs: null, policies: {} };
  for (const [i, { expr, vars, bindings, want }] of examples.entries()) {
    let program;
    try {
      program = await impl.prepare(expr, vars, {});
      const data = activation(bindings, vars, impl);
      const unwrap = impl.unwrap ?? ((x) => x);
      if (unwrap(await program.eval(data)) !== want) throw new Error("wrong result");
      metrics.loadMs ??= performance.now() - start;
      for (let j = 0; j < 100; j++) await program.eval(data);
      const begin = performance.now();
      const iterations = 2000;
      for (let j = 0; j < iterations; j++) await program.eval(data);
      metrics.policies[i] = ((performance.now() - begin) * 1000) / iterations;
    } catch (error) {
      metrics.policies[i] = String(error?.message ?? error).slice(0, 150);
    } finally {
      program?.dispose?.();
    }
  }
  return metrics;
}

export async function typing(impl) {
  const probes = [
    ["declared", "value", { value: "int" }, "int"],
    ["wrongType", "value.startsWith('x')", { value: "int" }, "reject"],
    ["field", "risk.tire", { risk: { tier: "string" } }, "reject"],
    ["output", "risk.tier == 'high' ? 'two' : 'one'", { risk: { tier: "string" } }, "string"],
  ];
  const report = {};
  for (const [key, expr, vars, want] of probes) {
    let program;
    try {
      program = await impl.prepare(expr, vars, {});
      report[key] = want === program.outputType;
    } catch {
      report[key] = want === "reject";
    } finally {
      program?.dispose?.();
    }
  }
  return report;
}
