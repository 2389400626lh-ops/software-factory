import type { KmsProvider } from "@agentrail/blobs";
import { secret } from "@agentrail/broker";
import {
  createKmsVault,
  type KmsVaultStorage,
  type VaultAddress,
  type VaultRow,
} from "@agentrail/broker/kms-vault";
import type { StoreTransaction } from "@agentrail/store";
import {
  choice,
  fail,
  field,
  forges,
  id,
  type ModelKey,
  now,
  providers,
  type Repo,
  type Role,
  type Workspace,
} from "./model.ts";

function masked(value: string) {
  const suffixLength = Math.min(4, Math.floor(value.length / 2));
  return suffixLength ? `••••…${value.slice(-suffixLength)}` : "••••";
}
export type Verifier = (provider: string, kind: string, value: string) => Promise<boolean>;
export function vaultFor(w: Workspace, kms: KmsProvider, tx: StoreTransaction) {
  const key = (a: VaultAddress) =>
    `hosted-vault/${JSON.stringify([a.tenantId, a.teamId, a.purpose, a.keyId])}`;
  const rows: KmsVaultStorage = {
    async read(a) {
      const raw = await tx.get("checkpoint", key(a));
      return raw ? (JSON.parse(raw) as VaultRow) : { revision: 0, sealed: null };
    },
    async compareAndSwap(a, expected, next) {
      const current = await this.read(a);
      if (current.revision !== expected.revision || current.sealed !== expected.sealed)
        return false;
      await tx.put("checkpoint", key(a), JSON.stringify(next));
      return true;
    },
    async *list(scope) {
      for (const row of await tx.entries!("checkpoint")) {
        if (!row.key.startsWith("hosted-vault/") || JSON.parse(row.value).sealed === null) continue;
        const [tenantId, teamId, purpose, keyId] = JSON.parse(row.key.slice(13));
        if (tenantId === scope.tenantId && teamId === scope.teamId)
          yield { tenantId, teamId, purpose, keyId };
      }
    },
  };
  return createKmsVault({ tenantId: w.tenantId, teamId: w.teamId }, kms, rows);
}
export async function credentials(
  w: Workspace,
  role: Role,
  tx: StoreTransaction,
  kms: KmsProvider,
  path: string[],
  method: string,
  b: Record<string, unknown>,
  origin: string,
  verify?: Verifier,
) {
  const [resource, record, action] = path;
  const vault = vaultFor(w, kms, tx);
  const model = resource === "model-keys";
  if (!model && resource !== "repos") return fail(404, "Unknown resource");
  if (method === "GET" && path.length === 1)
    return Response.json(model ? { keys: w.keys } : { repos: w.repos });
  if (!["owner", "admin", ...(model ? [] : ["maintainer"])].includes(role))
    fail(403, "Role required");
  if (model && path.length === 1 && method === "PUT") {
    const provider = choice(b.provider, providers),
      authKind = choice(b.authKind, ["api_key", "subscription"]),
      label = b.label === undefined ? provider : field(b, "label"),
      value = field(b, "secret", 16384);
    if (value.trim().length < 8) fail(400, "Invalid secret");
    const previous = w.keys.find(
      (k) => k.provider === provider && k.authKind === authKind && k.label === label,
    );
    const key: ModelKey = {
      id: previous?.id ?? id(),
      provider,
      authKind,
      label,
      billingOrigin: "byo",
      maskedKey: masked(value),
      status: "active",
      updatedAt: now(),
    };
    await vault.putSecret("provider-account", `model_key/${key.id}`, secret(value));
    w.keys = w.keys.filter((k) => k.id !== key.id).concat(key);
    return Response.json({ key });
  }
  if (!model && path.length === 1 && method === "POST") {
    const forge = choice(b.forge, forges),
      fullName = field(b, "fullName"),
      authMode = choice(b.authMode, ["pat", "github_app", "oauth"]);
    if (!/^[a-z\d_-][a-z\d._-]*\/[a-z\d_-][a-z\d._-]*$/i.test(fullName))
      fail(400, "Invalid repository name");
    if (w.repos.some((r) => r.fullName.toLowerCase() === fullName.toLowerCase()))
      fail(409, "Repository already connected");
    const installationId = b.installationId !== undefined ? field(b, "installationId") : undefined;
    if (authMode === "github_app" && (forge !== "github" || !installationId))
      fail(400, "GitHub installation required");
    const token =
      b.token === undefined && authMode === "github_app" ? undefined : field(b, "token", 16384);
    const repoId = id(),
      repo: Repo = {
        id: repoId,
        forge,
        fullName,
        authMode,
        defaultBranch: b.defaultBranch === undefined ? "main" : field(b, "defaultBranch"),
        ...(installationId && { installationId }),
        ...(token && { maskedToken: masked(token) }),
        webhookUrl: `${origin}/api/hosted/hooks/${w.id}/${repoId}`,
        status: "connected",
        connectedAt: now(),
      };
    if (token) await vault.putSecret("integration", `forge_token/${repo.id}`, secret(token));
    if (b.webhookSecret !== undefined)
      await vault.putSecret(
        "integration",
        `webhook_secret/${repo.id}`,
        secret(field(b, "webhookSecret", 16384)),
      );
    w.repos.push(repo);
    return Response.json({ repo }, { status: 201 });
  }
  if (model) {
    const key = w.keys.find((k) => k.id === record);
    if (!key) fail(404, "Unknown model key");
    const address = `model_key/${key.id}`;
    if (action === "verify" && path.length === 3 && method === "POST") {
      const v = (await vault.getSecret("provider-account", address))?.expose();
      if (!v || !(verify ? await verify(key.provider, key.authKind, v) : validModelKey(key, v)))
        fail(400, "Credential format or integrity check failed");
      key.status = "verified";
      key.updatedAt = key.verifiedAt = now();
      return Response.json({ ok: true, key });
    }
    if (path.length === 2 && method === "DELETE") {
      await vault.deleteSecret("provider-account", address);
      w.keys = w.keys.filter((k) => k.id !== record);
      return Response.json({ ok: true });
    }
  } else {
    const repo = w.repos.find((r) => r.id === record);
    if (!repo) fail(404, "Unknown repository");
    if (action === "verify" && path.length === 3 && method === "POST") {
      const token = await vault.getSecret("integration", `forge_token/${repo.id}`);
      if (
        repo.maskedToken &&
        (!token || (verify && !(await verify(repo.forge, repo.authMode, token.expose()))))
      )
        fail(400, "Repository credential integrity check failed");
      await vault.getSecret("integration", `webhook_secret/${repo.id}`);
      repo.status = "verified";
      return Response.json({ ok: true, repo });
    }
    if (path.length === 2 && method === "DELETE") {
      for (const purpose of ["forge_token", "webhook_secret"])
        await vault.deleteSecret("integration", `${purpose}/${repo.id}`);
      w.repos = w.repos.filter((r) => r.id !== record);
      return Response.json({ ok: true });
    }
  }
  return fail(404, "Unknown credential route");
}
function validModelKey(k: ModelKey, v: string) {
  if (/\s/.test(v) || v.length < 8) return false;
  if (k.authKind === "subscription") return true;
  return v.startsWith({ anthropic: "sk-ant-", openai: "sk-", gemini: "AIza" }[k.provider]);
}
