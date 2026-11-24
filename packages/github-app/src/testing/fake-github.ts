import { generateKeyPairSync, verify } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { GitHubHost } from "../hosts.ts";
import type { AppManifest } from "../manifest.ts";

/**
 * An in-process fake of the GitHub pieces the manifest flow touches: the web
 * form (`/settings/apps/new`, `/organizations/<org>/settings/apps/new`), the
 * conversion endpoint and `GET /app/installations`. It listens on
 * 127.0.0.1:0, lays its API out like GitHub Enterprise Server (`/api/v3`),
 * and issues throwaway RSA keys and `test-…` secrets. Tests only.
 */
export interface FakeGitHubBehaviour {
  /** Status of the conversion endpoint. 201 by default. */
  conversionStatus: number;
  /** `message` of an error answer. */
  conversionMessage: string;
  /** Replaces a 2xx conversion body, to test malformed answers. */
  conversionBody: unknown;
  /** Delay before the conversion answers. */
  conversionDelayMs: number;
  /** What the form's redirect does with `state`. */
  redirectState: "echo" | "omit" | "tamper";
  /** Whether the redirect carries a `code`. */
  redirectCode: "issue" | "omit";
  /** Installations show up only after this many list calls. */
  installationsVisibleAfter: number;
  /** Page size of `GET /app/installations` (GitHub caps it at 100). */
  installationsPageSize: number;
  /** Statuses returned by the next list calls, consumed one per call. */
  installationsFailures: number[];
  /** Puts a Link `next` pointing at another origin on the first page. */
  foreignNextLink: boolean;
}

export interface FakeApp {
  readonly id: number;
  readonly slug: string;
  readonly name: string;
  readonly clientId: string;
  readonly owner: { readonly login: string; readonly type: string };
  readonly manifest: AppManifest;
  /** In the clear, for assertions. Throwaway. */
  readonly pem: string;
  readonly clientSecret: string;
  readonly webhookSecret: string | null;
  readonly publicKeyPem: string;
  readonly installations: { id: number; account: string; type: string }[];
}

export interface FormPost {
  readonly path: string;
  readonly state: string | null;
  readonly manifest: AppManifest;
}

export interface FakeGitHub {
  readonly origin: string;
  readonly host: GitHubHost;
  readonly behaviour: FakeGitHubBehaviour;
  readonly formPosts: FormPost[];
  readonly conversions: { readonly code: string; readonly status: number }[];
  readonly installationCalls: { readonly authorized: boolean; readonly status: number }[];
  readonly apps: FakeApp[];
  /** Simulates the owner installing the app on an account. */
  addInstallation(app: FakeApp, account: string, type?: string): number;
  /** Registers an app directly, skipping the form (for installation tests). */
  registerApp(manifest: AppManifest, owner?: string): FakeApp;
  close(): Promise<void>;
}

export const FAKE_USER = "test-owner";

export async function startFakeGitHub(
  overrides: Partial<FakeGitHubBehaviour> = {},
): Promise<FakeGitHub> {
  const behaviour: FakeGitHubBehaviour = {
    conversionStatus: 201,
    conversionMessage: "Not Found",
    conversionBody: undefined,
    conversionDelayMs: 0,
    redirectState: "echo",
    redirectCode: "issue",
    installationsVisibleAfter: 0,
    installationsPageSize: 100,
    installationsFailures: [],
    foreignNextLink: false,
    ...overrides,
  };
  const formPosts: FormPost[] = [];
  const conversions: { code: string; status: number }[] = [];
  const installationCalls: { authorized: boolean; status: number }[] = [];
  const apps: FakeApp[] = [];
  const pending = new Map<string, { manifest: AppManifest; owner: string; type: string }>();
  let nextId = 1000;
  let nextInstallation = 5000;
  let listCalls = 0;
  let origin = "";

  const registerApp = (manifest: AppManifest, owner = FAKE_USER, type = "User"): FakeApp => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const id = nextId++;
    const slug = manifest.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    const app: FakeApp = {
      id,
      slug,
      name: manifest.name,
      clientId: `Iv23-test-${id}`,
      owner: { login: owner, type },
      manifest,
      pem: privateKey,
      publicKeyPem: publicKey,
      clientSecret: `test-client-secret-${hex()}`,
      webhookSecret: manifest.hook_attributes.active ? `test-webhook-secret-${hex()}` : null,
      installations: [],
    };
    apps.push(app);
    return app;
  };

  const server = createServer((req, res) => {
    void route(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", origin);
    const path = url.pathname;
    const form = /^\/(?:organizations\/([^/]+)\/)?settings\/apps\/new$/.exec(path);
    if (req.method === "POST" && form !== null) {
      const body = new URLSearchParams(await readBody(req));
      let manifest: AppManifest;
      try {
        manifest = JSON.parse(body.get("manifest") ?? "") as AppManifest;
      } catch {
        return send(res, 400, { message: "manifest is not JSON" });
      }
      const state = url.searchParams.get("state");
      formPosts.push({ path, state, manifest });
      const code = `testcode${hex()}`;
      const org = form[1] === undefined ? undefined : decodeURIComponent(form[1]);
      pending.set(code, {
        manifest,
        owner: org ?? FAKE_USER,
        type: org === undefined ? "User" : "Organization",
      });
      const target = new URL(manifest.redirect_url);
      if (behaviour.redirectCode === "issue") target.searchParams.set("code", code);
      if (behaviour.redirectState === "echo" && state !== null)
        target.searchParams.set("state", state);
      if (behaviour.redirectState === "tamper") target.searchParams.set("state", "forged-state");
      res.writeHead(302, { location: target.toString() });
      res.end();
      return;
    }

    const conversion = /^\/api\/v3\/app-manifests\/([^/]+)\/conversions$/.exec(path);
    if (req.method === "POST" && conversion !== null) {
      const code = decodeURIComponent(conversion[1] ?? "");
      if (behaviour.conversionDelayMs > 0) await delay(behaviour.conversionDelayMs);
      const entry = pending.get(code);
      let status = behaviour.conversionStatus;
      if (entry === undefined && status < 300) status = 404;
      conversions.push({ code, status });
      if (status >= 300) return send(res, status, { message: behaviour.conversionMessage });
      pending.delete(code);
      if (entry === undefined) return send(res, 404, { message: "Not Found" });
      const app = registerApp(entry.manifest, entry.owner, entry.type);
      const body = behaviour.conversionBody ?? {
        id: app.id,
        slug: app.slug,
        node_id: `A_test${app.id}`,
        owner: { login: app.owner.login, type: app.owner.type },
        name: app.name,
        description: entry.manifest.description,
        external_url: entry.manifest.url,
        html_url: `${origin}/apps/${app.slug}`,
        created_at: "2026-11-24T12:00:00Z",
        updated_at: "2026-11-24T12:00:00Z",
        permissions: entry.manifest.default_permissions,
        events: entry.manifest.default_events,
        client_id: app.clientId,
        client_secret: app.clientSecret,
        webhook_secret: app.webhookSecret,
        pem: app.pem,
      };
      return send(res, status, body);
    }

    if (req.method === "GET" && path === "/api/v3/app/installations") {
      const app = authenticate(req.headers.authorization);
      if (app === null) {
        installationCalls.push({ authorized: false, status: 401 });
        return send(res, 401, { message: "A JSON web token could not be decoded" });
      }
      const failure = behaviour.installationsFailures.shift();
      if (failure !== undefined) {
        installationCalls.push({ authorized: true, status: failure });
        return send(res, failure, { message: "fake failure" });
      }
      listCalls++;
      installationCalls.push({ authorized: true, status: 200 });
      const visible = listCalls > behaviour.installationsVisibleAfter ? app.installations : [];
      const size = Math.min(
        Number(url.searchParams.get("per_page") ?? 30),
        behaviour.installationsPageSize,
      );
      const page = Number(url.searchParams.get("page") ?? 1);
      const slice = visible.slice((page - 1) * size, page * size);
      const headers: Record<string, string> = {};
      if (page * size < visible.length) {
        const next = new URL(url.toString());
        next.searchParams.set("page", String(page + 1));
        headers.link = `<${behaviour.foreignNextLink ? `https://elsewhere.invalid${next.pathname}${next.search}` : next.toString()}>; rel="next"`;
      }
      return send(
        res,
        200,
        slice.map((i) => ({
          id: i.id,
          app_id: app.id,
          app_slug: app.slug,
          account: { login: i.account, type: i.type },
          target_type: i.type,
          repository_selection: "selected",
        })),
        headers,
      );
    }
    send(res, 404, { message: "Not Found" });
  }

  function authenticate(header: string | undefined): FakeApp | null {
    const token = /^Bearer (.+)$/.exec(header ?? "")?.[1];
    if (token === undefined) return null;
    const [h, p, s] = token.split(".");
    if (h === undefined || p === undefined || s === undefined) return null;
    let header0: { alg?: unknown };
    let payload: { iss?: unknown; iat?: unknown; exp?: unknown };
    try {
      header0 = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
      payload = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    } catch {
      return null;
    }
    if (header0.alg !== "RS256") return null;
    const app = apps.find((a) => a.clientId === payload.iss || String(a.id) === payload.iss);
    if (app === undefined) return null;
    const signed = verify(
      "sha256",
      Buffer.from(`${h}.${p}`),
      app.publicKeyPem,
      Buffer.from(s, "base64url"),
    );
    const now = Math.floor(Date.now() / 1000);
    if (!signed || typeof payload.iat !== "number" || typeof payload.exp !== "number") return null;
    if (payload.exp <= now || payload.iat > now + 60 || payload.exp - payload.iat > 660)
      return null;
    return app;
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null)
    throw new Error("fake GitHub has no address");
  origin = `http://127.0.0.1:${address.port}`;

  return {
    origin,
    host: { webBaseUrl: origin, apiBaseUrl: `${origin}/api/v3` },
    behaviour,
    formPosts,
    conversions,
    installationCalls,
    apps,
    registerApp: (manifest, owner) => registerApp(manifest, owner),
    addInstallation(app, account, type = "User") {
      const id = nextInstallation++;
      app.installations.push({ id, account, type });
      return id;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function hex(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
