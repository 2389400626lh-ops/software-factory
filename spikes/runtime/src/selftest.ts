import { createApp } from "./app.ts";
import type { OpenSqlite } from "./sqlite.ts";

/** Exercise every dependency through the app without opening a port. Returns results as JSON-able data. */
export async function selfTest(openSqlite: OpenSqlite, runtime: string) {
  const app = createApp(openSqlite, runtime);
  const j = async (
    r: Response | Promise<Response>,
  ): Promise<Record<string, unknown> & { ok?: boolean; seq?: number; length?: number }> =>
    (await r).json() as never;
  const good = "name: demo\nsteps:\n  - build\n  - test\n";
  const bad = "name: ''\nextra: 1\n";
  const results = {
    runtime,
    health: await j(app.request("/health")),
    yamlAjvGood: await j(app.request("/validate", { method: "POST", body: good })),
    yamlAjvBad: await j(app.request("/validate", { method: "POST", body: bad })),
    insert: await j(app.request("/events", { method: "POST", body: "{}" })),
    list: await j(app.request("/events")),
    contracts: await j(app.request("/eventid/node-a:7")),
    docker: await j(app.request("/docker")),
  };
  const pass =
    results.health.ok === true &&
    results.yamlAjvGood.ok === true &&
    results.yamlAjvBad.ok === false &&
    results.list.length === 1 &&
    results.contracts.seq === 7;
  return { pass, results };
}
