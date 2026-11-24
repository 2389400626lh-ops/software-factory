#!/usr/bin/env bun
import { run } from "./main.ts";

const outcome = run(process.argv.slice(2), { cwd: process.cwd() });
if (outcome.stdout) process.stdout.write(outcome.stdout);
if (outcome.stderr) process.stderr.write(outcome.stderr);
process.exitCode = outcome.code;
