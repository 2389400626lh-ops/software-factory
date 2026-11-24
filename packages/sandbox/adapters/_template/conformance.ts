import { sandboxConformance } from "@agentrail/sandbox/testkit";
import { describe, it } from "vitest";
import { createExampleProvider } from "./index.ts";

sandboxConformance(
  { describe, it },
  "example",
  () => {
    const apiKey = process.env.EXAMPLE_SANDBOX_API_KEY;
    if (!apiKey) throw new Error("EXAMPLE_SANDBOX_API_KEY is required for this suite");
    return createExampleProvider({ apiKey });
  },
  process.env.EXAMPLE_SANDBOX_TESTS === "1"
    ? {}
    : { skip: "set EXAMPLE_SANDBOX_TESTS=1 to run the live provider suite" },
);
