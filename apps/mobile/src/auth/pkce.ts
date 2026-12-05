type RandomBytes = () => Uint8Array;

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function base64url(bytes: Uint8Array) {
  let output = "";
  let pending = 0;
  let bits = 0;
  for (const byte of bytes) {
    pending = (pending << 8) | byte;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      output += alphabet.charAt((pending >>> bits) & 63);
    }
  }
  if (bits) output += alphabet.charAt((pending << (6 - bits)) & 63);
  return output;
}

const secureRandomBytes: RandomBytes = () => globalThis.crypto.getRandomValues(new Uint8Array(32));

export function generateState(randomBytes: RandomBytes = secureRandomBytes): string {
  const bytes = randomBytes();
  if (bytes.length !== 32) throw new RangeError("PKCE requires 32 random bytes.");
  return base64url(bytes);
}

export async function generatePkcePair(
  randomBytes: RandomBytes = secureRandomBytes,
  subtle: Pick<SubtleCrypto, "digest"> | null = globalThis.crypto?.subtle ?? null,
): Promise<{ verifier: string; challenge: string }> {
  const verifier = generateState(randomBytes);
  const input = Uint8Array.from(verifier, (character) => character.charCodeAt(0));
  const digest = subtle
    ? new Uint8Array(await subtle.digest("SHA-256", input))
    : sha256Verifier(input);
  return { verifier, challenge: base64url(digest) };
}

// FIPS 180-4 SHA-256 round constants.
const roundConstants = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
] as const;

function rotate(value: number, distance: number) {
  return (value >>> distance) | (value << (32 - distance));
}

/** Hermes may lack SubtleCrypto. A generated 43-byte verifier fits in one padded SHA-256 block. */
function sha256Verifier(input: Uint8Array): Uint8Array {
  const block = new Uint8Array(64);
  block.set(input);
  block[input.length] = 0x80;
  const view = new DataView(block.buffer);
  view.setUint32(60, input.length * 8);

  const schedule = new DataView(new ArrayBuffer(64 * 4));
  const word = (i: number) => schedule.getUint32(i * 4);
  for (let i = 0; i < 16; i++) schedule.setUint32(i * 4, view.getUint32(i * 4));
  for (let i = 16; i < 64; i++) {
    const x = word(i - 15);
    const y = word(i - 2);
    const small0 = rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3);
    const small1 = rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10);
    schedule.setUint32(i * 4, word(i - 16) + small0 + word(i - 7) + small1);
  }

  const initial = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ] as const;
  let [a, b, c, d, e, f, g, h]: [number, number, number, number, number, number, number, number] = [
    ...initial,
  ];
  for (const [i, constant] of roundConstants.entries()) {
    const big1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25);
    const choice = (e & f) ^ (~e & g);
    const temp1 = h + big1 + choice + constant + word(i);
    const big0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22);
    const majority = (a & b) ^ (a & c) ^ (b & c);
    h = g;
    g = f;
    f = e;
    e = (d + temp1) | 0;
    d = c;
    c = b;
    b = a;
    a = (temp1 + big0 + majority) | 0;
  }
  const result = new DataView(new ArrayBuffer(32));
  for (const [i, value] of [a, b, c, d, e, f, g, h].entries()) {
    result.setUint32(i * 4, value + (initial[i] ?? 0));
  }
  return new Uint8Array(result.buffer);
}

export function parseSsoCallbackUrl(
  rawUrl: string,
  expectedRedirectUri: string,
  expectedState: string,
): { code: string } | undefined {
  // Match the raw scheme, authority and path before any URL normalization.
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#@%\\\s]+\/[^?#@%\\\s]*$/.test(expectedRedirectUri))
    return;
  const prefix = `${expectedRedirectUri}?`;
  if (
    !expectedState ||
    rawUrl.length > 4096 ||
    !rawUrl.startsWith(prefix) ||
    /[#\\\s]/.test(rawUrl)
  )
    return;
  const query = rawUrl.slice(prefix.length);
  try {
    const params = new Map<string, string>();
    for (const field of query.split("&")) {
      const equals = field.indexOf("=");
      if (equals < 1) return;
      const name = decodeURIComponent(field.slice(0, equals).replaceAll("+", " "));
      if (params.has(name)) return;
      params.set(name, decodeURIComponent(field.slice(equals + 1).replaceAll("+", " ")));
    }
    if (params.has("error") || params.has("error_description") || params.has("error_uri")) return;
    if (params.get("state") !== expectedState) return;
    const code = params.get("code");
    if (code && /^[A-Za-z0-9._~-]{1,512}$/.test(code)) return { code };
  } catch {
    return;
  }
}
