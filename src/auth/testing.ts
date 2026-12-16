/** Test support: a local team key set and token minting. Not used by the server. */
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";

export const TEAM = "https://example.cloudflareaccess.com";
export const AUD = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

export async function teamKeys() {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const jwks = { keys: [jwk] };
  return { privateKey, jwks, keys: createLocalJWKSet(jwks) };
}

export type Signer = Awaited<ReturnType<typeof teamKeys>>["privateKey"];

/** A Cloudflare-shaped assertion; `claims` overrides or (with undefined) removes defaults. */
export async function mint(
  key: Signer,
  claims: Record<string, unknown> = {},
  header: { alg?: string; kid?: string } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    iss: TEAM,
    aud: [AUD],
    sub: "user-1",
    iat: now,
    nbf: now,
    exp: now + 300,
    ...claims,
  };
  for (const [name, value] of Object.entries(payload)) {
    if (value === undefined) Reflect.deleteProperty(payload, name);
  }
  return new SignJWT(payload)
    .setProtectedHeader({ alg: header.alg ?? "RS256", kid: header.kid ?? "k1" })
    .sign(key);
}
