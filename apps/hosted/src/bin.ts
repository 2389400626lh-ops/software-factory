import { createHostedApp } from "./index.ts";

const port = Number(process.env.PORT ?? 7347),
  hostname = process.env.HOST ?? "0.0.0.0";
if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error("Invalid PORT");
const serve = process.versions.bun
  ? (await import("@agentrail/server/serve-bun")).serveBun
  : (await import("@agentrail/server/serve-node")).serveNode;
const app = await createHostedApp({
  posthogProjectToken: process.env.HOSTED_POSTHOG_PROJECT_TOKEN,
  posthogRegion: process.env.HOSTED_POSTHOG_REGION,
});
try {
  const server = await serve({ port, hostname, fetch: app.fetch });
  console.info(`Hosted factory listening on port ${server.port}`);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await server.close();
    await app.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
} catch (error) {
  await app.close();
  throw error;
}
