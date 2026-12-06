#!/usr/bin/env bun
import { pathToFileURL } from "node:url";
import { type QualificationDriver, qualify } from "../src/qualification.ts";

const report = await qualify({
  args: process.argv.slice(2),
  async load(path) {
    const driver = await import(pathToFileURL(path).href);
    if (typeof driver.createQualificationDriver !== "function") {
      throw new Error("Missing createQualificationDriver export");
    }
    return (await driver.createQualificationDriver()) as QualificationDriver;
  },
});
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.ok ? 0 : 1;
