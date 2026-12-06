import { pathToFileURL } from "node:url";
import { runRunner, runRunnerCli } from "@agentrail/hosted-runner";

export { runRunner };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runRunnerCli(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : "Runner failed");
    process.exitCode = 1;
  });
}
