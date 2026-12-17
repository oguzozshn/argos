/**
 * Which device a request comes from. Plain TypeScript, no Workers API, so the
 * tests run it under Node.
 */

const DEVICE_PATTERN = /^[a-z0-9_-]{1,32}$/;

/** Tokens shorter than this are ignored: a typo in the secret must not leave a guessable one. */
export const MIN_TOKEN_LENGTH = 32;

/**
 * Constant time for strings of one length, so a token cannot be guessed one
 * character at a time. A length mismatch returns early; the length of a
 * random token is not the secret.
 */
function sameSecret(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  if (x.byteLength !== y.byteLength || x.byteLength === 0) return false;
  let diff = 0;
  for (let i = 0; i < x.byteLength; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

/**
 * The device the `Authorization` header's token belongs to, or null.
 * `tokensJson` is the `SYNC_TOKENS` secret: `{"pc": "…", "phone": "…"}`.
 * Every entry is compared, matched or not, so the time taken does not say
 * which device was hit.
 */
export function deviceFor(authorization: string | null, tokensJson: string | undefined): string | null {
  if (!authorization?.startsWith("Bearer ") || !tokensJson) return null;
  let tokens: unknown;
  try {
    tokens = JSON.parse(tokensJson);
  } catch {
    return null;
  }
  if (typeof tokens !== "object" || tokens === null || Array.isArray(tokens)) return null;
  const given = authorization.slice("Bearer ".length);
  let found: string | null = null;
  for (const [device, token] of Object.entries(tokens)) {
    if (typeof token !== "string" || token.length < MIN_TOKEN_LENGTH || !DEVICE_PATTERN.test(device)) continue;
    if (sameSecret(given, token) && found === null) found = device;
  }
  return found;
}
