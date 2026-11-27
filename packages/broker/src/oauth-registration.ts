import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { missing, writePrivateFile } from "./files.ts";
import type { SigningKey } from "./keys.ts";
import {
  clientMetadataDocument,
  endpoint,
  fail,
  field,
  type Json,
  type OAuthTransport,
  object,
  type Provider,
  registrationMetadata,
  request,
} from "./oauth-discovery.ts";

/** Persists only a public DCR id. Concurrent first connects use the first published registration. */
export async function clientIdentity(
  config: Provider,
  metadata: Json,
  key: SigningKey,
  clientUrl: string | undefined,
  directory: string,
  transport: OAuthTransport,
  signal: AbortSignal,
) {
  if (metadata.client_id_metadata_document_supported === true && clientUrl)
    return clientMetadataDocument(clientUrl, key).client_id;
  const path = join(
    directory,
    `${createHash("sha256")
      .update(JSON.stringify([config.issuer, key.kid]))
      .digest("hex")}.client-id`,
  );
  try {
    return field(readFileSync(path, "utf8"));
  } catch (error) {
    if (!missing(error)) throw error;
  }
  if (!metadata.registration_endpoint)
    fail("Configure a supported client metadata URL or enable dynamic registration");
  const registrationRequest = registrationMetadata(key);
  if (!metadata.device_authorization_endpoint)
    registrationRequest.grant_types = ["authorization_code", "refresh_token"];
  const response = await request(transport, endpoint(metadata.registration_endpoint, config), {
    signal,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(registrationRequest),
  });
  if (response.status !== 201) fail("Client registration rejected");
  const registration = await object(response);
  if (registration.token_endpoint_auth_method !== "private_key_jwt")
    fail("Registration did not accept broker client authentication");
  const id = field(registration.client_id);
  try {
    writePrivateFile(path, Buffer.from(id), true);
    return id;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return field(readFileSync(path, "utf8"));
  }
}
