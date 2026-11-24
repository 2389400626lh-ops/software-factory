import { readFileSync } from "node:fs";
import { compile, evaluate } from "../../packages/cel/src/index.ts";
import { openReactor } from "../../packages/cel/src/wasm.ts";
import { benchmark, typing } from "./run-candidate.mjs";

const [mode, corpus, wasm] = process.argv.slice(2);

if (mode === "suite") {
  const reactor = openReactor(readFileSync(wasm));
  for (const line of readFileSync(corpus, "utf8").trimEnd().split("\n")) {
    const item = JSON.parse(line);
    const detail = reactor(item);
    console.log(
      JSON.stringify({
        suite: item.suite,
        section: item.section,
        name: item.test.name,
        result: detail === "" ? "pass" : "fail",
        detail,
      }),
    );
  }
} else {
  const start = performance.now();
  const impl = {
    int: Number,
    prepare(expr, variables) {
      const result = compile(expr, { variables, expect: "any" });
      if (!result.ok) throw new Error(result.errors[0].message);
      return {
        outputType: result.program.outputType,
        eval(bindings) {
          const value = evaluate(result.program, bindings);
          if (!value.ok) throw new Error(value.error.message);
          return value.value;
        },
      };
    },
  };
  const metrics = await benchmark(impl, start);
  metrics.typing = await typing(impl);
  console.log(JSON.stringify(metrics));
}
