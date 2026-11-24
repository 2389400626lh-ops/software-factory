import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expectationsDocument } from "./expectations.ts";

const target = fileURLToPath(new URL("../expectations.json", import.meta.url));
writeFileSync(target, `${JSON.stringify(expectationsDocument(), null, 2)}\n`);
console.log(`wrote ${target}`);
