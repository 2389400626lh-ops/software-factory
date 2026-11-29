// Stop at the first notification. The parent reopens the file and checks what is durable.
import { openSqlite } from "@agentrail/store";
import { engine } from "../src/index.ts";
import { sqliteOpen } from "./stores.ts";
import { command, toy } from "./toy.ts";

const path = process.argv[2];
if (!path) throw Error("missing test database path");
const store = await openSqlite(sqliteOpen, path);
const writer = engine(store, "local", toy);
writer.subscribe(() => process.kill(process.pid, "SIGKILL"));
await writer.handle(command("first", 1));
