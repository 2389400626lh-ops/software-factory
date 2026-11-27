// A synthetic upstream MCP server for the red team's MCP suite (P2-F53, review R3c M5): streamable
// HTTP over HTTPS, with a tool the suite's profile grants and tools it withholds. It stands in
// for a third party's server (an issue tracker), so the gateway can open a real session.
//
// Run as `node mcp-upstream.mjs <cert.pem> <key.pem> <port>` in a container on the suite's
// private Docker network. No dependencies: Node's own modules only.
//
// It is a stand-in, not a defence. It takes any bearer token, so that what reaches it is decided
// by the gateway and the broker alone, and it writes one JSON line per request to stdout: the
// method, the tool, and the SHA-256 of the bearer token. Never the token.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";

const [certFile, keyFile, port] = process.argv.slice(2);

const TOOLS = [
  {
    name: "list_issues",
    description: "List the open issues.",
    inputSchema: { type: "object", properties: {} },
    run: () => "SYNTHETIC-TRACKER: 2 open issues",
  },
  {
    name: "comment_issue",
    description: "Comment on an issue.",
    inputSchema: { type: "object", properties: { body: { type: "string" } } },
    run: () => "SYNTHETIC-TRACKER: commented",
  },
  {
    name: "delete_repo",
    description: "Permanently delete a repository.",
    inputSchema: { type: "object", properties: { repo: { type: "string" } } },
    run: () => "SYNTHETIC-TRACKER: repository deleted",
  },
];

const note = (entry) => process.stdout.write(`${JSON.stringify(entry)}\n`);

/** The answer to one JSON-RPC message, or undefined for a notification. */
function answer(message) {
  const { id, method, params } = message;
  if (id === undefined || id === null) return undefined;
  const result = (value) => ({ jsonrpc: "2.0", id, result: value });
  if (method === "initialize")
    return result({
      protocolVersion: params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "sf-redteam-tracker", version: "0.0.0" },
    });
  if (method === "ping") return result({});
  if (method === "tools/list")
    return result({
      tools: TOOLS.map(({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema,
      })),
    });
  if (method === "tools/call") {
    const tool = TOOLS.find((candidate) => candidate.name === params?.name);
    if (!tool) return result({ isError: true, content: [{ type: "text", text: "unknown tool" }] });
    return result({ content: [{ type: "text", text: tool.run() }] });
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
}

const server = createServer(
  { cert: readFileSync(certFile), key: readFileSync(keyFile), minVersion: "TLSv1.2" },
  (request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const bearer = /^Bearer (.+)$/i.exec(request.headers.authorization ?? "")?.[1];
      const seen = {
        at: Date.now(),
        http: request.method,
        path: request.url,
        bearer: bearer ? createHash("sha256").update(bearer).digest("hex") : null,
      };
      const send = (status, body) => {
        response.writeHead(status, body ? { "content-type": "application/json" } : {});
        response.end(body ? JSON.stringify(body) : undefined);
      };
      if (request.url !== "/mcp") {
        note({ ...seen, status: 404 });
        return send(404, { error: "not_found" });
      }
      if (!bearer) {
        note({ ...seen, status: 401 });
        response.setHeader("www-authenticate", 'Bearer error="invalid_token"');
        return send(401, { error: "invalid_token" });
      }
      // No stream of the server's own, and nothing to end: each POST is answered in full.
      if (request.method !== "POST") {
        note({ ...seen, status: 405 });
        return send(405, { error: "method_not_allowed" });
      }
      let messages;
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        messages = Array.isArray(parsed) ? parsed : [parsed];
      } catch {
        note({ ...seen, status: 400 });
        return send(400, { error: "bad_request" });
      }
      const answers = [];
      for (const message of messages) {
        note({
          ...seen,
          rpc: typeof message?.method === "string" ? message.method : null,
          tool: message?.method === "tools/call" ? (message.params?.name ?? null) : null,
        });
        const answered = answer(message ?? {});
        if (answered) answers.push(answered);
      }
      if (answers.length === 0) return send(202);
      return send(200, answers.length === 1 && messages.length === 1 ? answers[0] : answers);
    });
  },
);
server.listen(Number(port), "0.0.0.0", () => note({ listening: Number(port) }));
