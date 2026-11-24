import { createLocalProvider } from "@agentrail/sandbox/local";
import { sandboxConformance } from "@agentrail/sandbox/testkit";
import { describe, it } from "vitest";

sandboxConformance({ describe, it }, "local", createLocalProvider);
