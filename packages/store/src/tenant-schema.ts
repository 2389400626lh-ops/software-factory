// Installed once in a dedicated hosted database by its DDL owner. No legacy store migration
// or application connection runs this script. Provision the cluster roles separately.
export const hostedRoles = ["sf_app", "sf_lookup", "sf_org_writer", "sf_provision"] as const;
export function createHostedRole(role: (typeof hostedRoles)[number]) {
  if (!hostedRoles.includes(role)) throw new Error("unknown hosted role");
  return `CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`;
}
export const hostedRoleDdl = hostedRoles.map((role) => `${createHostedRole(role)};`).join("\n");

export const sideStateTables = Object.freeze([
  "people_outbox",
  "slack_links",
  "push_subscriptions",
  "check_publications",
  "broker_runs",
  "broker_replays",
  "intake_cursors",
  "accepted_heads",
  "mcp_session_holds",
  "node_join_tokens",
  "effector_locks",
] as const);

const tenant = "NULLIF(current_setting('app.tenant_id', true),'')::uuid";
const team = "NULLIF(current_setting('app.team_id', true),'')";
const tenantPredicate = `tenant_id = ${tenant}`;
const teamPredicate = `${tenantPredicate} AND team_id = ${team}`;
const scope = `tenant_id uuid NOT NULL DEFAULT ${tenant}, team_id text NOT NULL DEFAULT ${team}`;
const prefix = "tenant_id,team_id";
const dataTables = {
  sf_state: `bucket text NOT NULL, key text NOT NULL, value text NOT NULL, PRIMARY KEY (${prefix},bucket,key)`,
  sf_event: `position bigint NOT NULL, id text NOT NULL, node text NOT NULL, seq bigint NOT NULL,
    body text NOT NULL, PRIMARY KEY (${prefix},position), UNIQUE (${prefix},id), UNIQUE (${prefix},node,seq)`,
  sf_queue: `kind text NOT NULL, key text NOT NULL, due double precision NOT NULL, ordinal bigint NOT NULL,
    done integer NOT NULL, body text NOT NULL, PRIMARY KEY (${prefix},kind,key)`,
  ...Object.fromEntries(
    sideStateTables.map((name) => [
      name,
      `id text NOT NULL, value text NOT NULL, holder text, epoch bigint, expires_at bigint,
      CHECK ((holder IS NULL AND epoch IS NULL AND expires_at IS NULL) OR
             (holder IS NOT NULL AND epoch IS NOT NULL AND expires_at IS NOT NULL)),
      PRIMARY KEY (${prefix},id)`,
    ]),
  ),
};

export const teamTables = Object.freeze([...Object.keys(dataTables), "team_versions"]);
const force = (name: string) => `ALTER TABLE hosted.${name} ENABLE ROW LEVEL SECURITY;
  ALTER TABLE hosted.${name} FORCE ROW LEVEL SECURITY;`;

export const hostedSchemaDdl = `
BEGIN;
DO $$ BEGIN
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC',current_database());
END $$;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA hosted;
COMMENT ON SCHEMA hosted IS 'agentrail hosted schema version 4';
CREATE SCHEMA sf_routing;
REVOKE ALL ON SCHEMA hosted, sf_routing FROM PUBLIC;
GRANT USAGE ON SCHEMA hosted TO sf_app,sf_org_writer,sf_provision;
GRANT USAGE ON SCHEMA sf_routing TO sf_lookup,sf_provision;
CREATE TABLE hosted.team_versions (${scope}, version integer NOT NULL CHECK (version=4), PRIMARY KEY (${prefix}));
${force("team_versions")}
CREATE POLICY team_read ON hosted.team_versions FOR SELECT TO sf_app USING (${teamPredicate});
CREATE POLICY team_birth ON hosted.team_versions FOR INSERT TO sf_provision WITH CHECK (${teamPredicate});
GRANT SELECT ON hosted.team_versions TO sf_app;
GRANT INSERT ON hosted.team_versions TO sf_provision;
${Object.entries(dataTables)
  .map(
    ([name, columns]) => `
CREATE TABLE hosted.${name} (${scope}, ${columns},
 FOREIGN KEY (${prefix}) REFERENCES hosted.team_versions (${prefix}));
${force(name)}
CREATE POLICY team_rows ON hosted.${name} FOR ALL TO sf_app USING (${teamPredicate}) WITH CHECK (${teamPredicate});
GRANT SELECT,INSERT,UPDATE,DELETE ON hosted.${name} TO sf_app;`,
  )
  .join("\n")}
CREATE INDEX sf_due ON hosted.sf_queue (${prefix},kind,done,due,ordinal,key);
CREATE INDEX sf_ordinal ON hosted.sf_queue (${prefix},ordinal);
CREATE TABLE hosted.org_config (tenant_id uuid NOT NULL DEFAULT ${tenant}, id text NOT NULL,
 value text NOT NULL, PRIMARY KEY (tenant_id,id));
${force("org_config")}
CREATE POLICY org_read ON hosted.org_config FOR SELECT TO sf_app USING (${tenantPredicate});
CREATE POLICY org_write ON hosted.org_config FOR ALL TO sf_org_writer USING (${tenantPredicate}) WITH CHECK (${tenantPredicate});
GRANT SELECT ON hosted.org_config TO sf_app;
GRANT SELECT,INSERT,UPDATE,DELETE ON hosted.org_config TO sf_org_writer;

CREATE TABLE sf_routing.credentials (kind text NOT NULL CHECK (kind IN
 ('session','device_key','relay_endpoint','sso_connection','enrollment_token')),
 digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'), tenant_id uuid NOT NULL, team_id text NOT NULL,
 active boolean NOT NULL DEFAULT true, PRIMARY KEY (kind,digest),
 FOREIGN KEY (${prefix}) REFERENCES hosted.team_versions (${prefix}));
GRANT INSERT, UPDATE(active), SELECT(kind,digest) ON sf_routing.credentials TO sf_provision;
CREATE FUNCTION sf_routing.resolve(text,text)
 RETURNS TABLE (tenant_id uuid,team_id text,kind text,active boolean)
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
 AS 'SELECT c.tenant_id,c.team_id,c.kind,c.active FROM sf_routing.credentials c WHERE c.kind=$1 AND c.digest=$2';
REVOKE ALL ON FUNCTION sf_routing.resolve(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sf_routing.resolve(text,text) TO sf_lookup;
COMMIT;`;
