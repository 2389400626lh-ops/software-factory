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

/** `w_<32 hex>`: the work item for a pull request. One for every open period. */
export async function workItemIdFor(host: string, repo: string, number: number): Promise<string> {
  return `w_${await digest32(key(host, repo, number))}`;
}

/**
 * `r_<32 hex>`: the verify-only run for one open period of a pull request. `reopens` is the
 * number of `reopened` events on the PR's timeline when the run starts: 0 for the first period,
 * whose id is the same digest as the work item's, and k ≥ 1 after the k-th reopen, digested as
 * `<key>@<k>` (contract.ts, VER-05 and INR-03).
 */
export async function verifyRunIdFor(
  host: string,
  repo: string,
  number: number,
  reopens = 0,
): Promise<string> {
  if (!Number.isSafeInteger(reopens) || reopens < 0)
    throw new RangeError(`reopens must be a whole number ≥ 0, not ${reopens}`);
  const base = key(host, repo, number);
  return `r_${await digest32(reopens === 0 ? base : `${base}@${reopens}`)}`;
}
