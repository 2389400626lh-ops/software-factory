/** The shared identity rules from contract.ts. Runtime-neutral (WebCrypto). */
async function digest32(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 32);
}

const key = (host: string, repo: string, number: number) =>
  `${host.toLowerCase()}/${repo.toLowerCase()}#${number}`;

/** `w_<32 hex>`: the work item for a pull request. */
export async function workItemIdFor(host: string, repo: string, number: number): Promise<string> {
  return `w_${await digest32(key(host, repo, number))}`;
}

/** `r_<32 hex>`: the one verify-only run for a pull request. */
export async function verifyRunIdFor(host: string, repo: string, number: number): Promise<string> {
  return `r_${await digest32(key(host, repo, number))}`;
}
