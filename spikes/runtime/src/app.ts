import { formatEventId, parseEventId } from "@agentrail/contracts";
import Ajv from "ajv";
import Docker from "dockerode";
import { Hono } from "hono";
import { Kysely } from "kysely";
import { parse as parseYaml } from "yaml";
import { sqliteDialect } from "./kysely-dialect.ts";
import type { OpenSqlite } from "./sqlite.ts";

interface Tables {
  events: { id: number; body: string };
}

const taskSchema = {
  type: "object",
  required: ["name", "steps"],
  additionalProperties: false,
  properties: {
    name: { type: "string", minLength: 1 },
    steps: { type: "array", items: { type: "string" }, minItems: 1 },
  },
} as const;

export function createApp(openSqlite: OpenSqlite, runtime: string, dbPath = ":memory:") {
  const raw = openSqlite(dbPath);
  raw.run(
    "create table if not exists events (id integer primary key autoincrement, body text not null)",
  );
  const db = new Kysely<Tables>({ dialect: sqliteDialect(raw) });
  // new Ajv() compiles with `new Function`: the thing we test in the compiled binary.
  const validate = new Ajv({ allErrors: true }).compile(taskSchema);
  const docker = new Docker({ socketPath: "/var/run/docker.sock" });

  const app = new Hono();
  app.get("/health", (c) => c.json({ ok: true, runtime }));
  app.post("/validate", async (c) => {
    const doc = parseYaml(await c.req.text());
    const ok = validate(doc);
    return c.json({ ok, errors: ok ? [] : validate.errors });
  });
  app.post("/events", async (c) => {
    const body = await c.req.text();
    const r = await db
      .insertInto("events")
      .values({ body } as never)
      .executeTakeFirstOrThrow();
    const id = Number(r.insertId);
    return c.json({ id, eventId: formatEventId("node-a", id) });
  });
  app.get("/events", async (c) => c.json(await db.selectFrom("events").selectAll().execute()));
  app.get("/eventid/:s", (c) => c.json(parseEventId(c.req.param("s"))));
  app.get("/docker", async (c) => {
    try {
      return c.json({ ok: true, version: (await docker.version()).Version });
    } catch (e) {
      return c.json({ ok: false, error: String(e) });
    }
  });
  return app;
}
