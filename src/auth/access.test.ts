import { SignJWT } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import {
  AUTH_REASONS,
  certsUrl,
  createAccessAuthenticator,
  teamIssuer,
  type Authenticate,
} from "./access.js";
import { AUD, mint, TEAM, teamKeys, type Signer } from "./testing.js";

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

describe("PRD-001.R25 Cloudflare Access assertion validation", () => {
  let key: Signer;
  let other: Signer;
  let auth: Authenticate;
  const now = () => Math.floor(Date.now() / 1000);

  beforeAll(async () => {
    const team = await teamKeys();
    key = team.privateKey;
    other = (await teamKeys()).privateKey;
    auth = createAccessAuthenticator({ teamDomain: TEAM, audience: AUD, keys: team.keys });
  });

  const one = (token: string) => auth({ "cf-access-jwt-assertion": [token] });

  it("PRD-001.R27: accepts a valid assertion as issuer plus subject", async () => {
    expect(await one(await mint(key))).toEqual({
      ok: true,
      identity: { issuer: TEAM, subject: "user-1" },
    });
  });

  it("PRD-001.R60: carries the token's email claim for email grants", async () => {
    expect(await one(await mint(key, { email: "user@example.com" }))).toEqual({
      ok: true,
      identity: { issuer: TEAM, subject: "user-1", email: "user@example.com" },
    });
    expect(await one(await mint(key, { email: 42 }))).toEqual({ ok: true, identity: { issuer: TEAM, subject: "user-1" } });
  });

  it("accepts a string audience claim", async () => {
    expect((await one(await mint(key, { aud: AUD }))).ok).toBe(true);
  });

  const cases: [string, () => Promise<Parameters<Authenticate>[0]>, string][] = [
    ["missing header", () => Promise.resolve({}), "missing-assertion"],
    ["empty header", () => Promise.resolve({ "cf-access-jwt-assertion": [""] }), "missing-assertion"],
    [
      "duplicate header",
      async () => ({ "cf-access-jwt-assertion": [await mint(key), await mint(key)] }),
      "duplicate-assertion",
    ],
    [
      "wrong audience",
      async () => ({ "cf-access-jwt-assertion": [await mint(key, { aud: ["other"] })] }),
      "bad-audience",
    ],
    [
      "wrong issuer",
      async () => ({
        "cf-access-jwt-assertion": [await mint(key, { iss: "https://other.cloudflareaccess.com" })],
      }),
      "bad-issuer",
    ],
    [
      "issuer with trailing slash",
      async () => ({ "cf-access-jwt-assertion": [await mint(key, { iss: `${TEAM}/` })] }),
      "bad-issuer",
    ],
    [
      "expired",
      async () => ({
        "cf-access-jwt-assertion": [await mint(key, { exp: now() - 60, iat: now() - 600 })],
      }),
      "expired",
    ],
    [
      "not yet valid",
      async () => ({ "cf-access-jwt-assertion": [await mint(key, { nbf: now() + 600 })] }),
      "not-yet-valid",
    ],
    [
      "iat in the future",
      async () => ({ "cf-access-jwt-assertion": [await mint(key, { iat: now() + 3600 })] }),
      "bad-claim",
    ],
    [
      "no exp",
      async () => ({ "cf-access-jwt-assertion": [await mint(key, { exp: undefined })] }),
      "missing-claim",
    ],
    [
      "no iat",
      async () => ({ "cf-access-jwt-assertion": [await mint(key, { iat: undefined })] }),
      "missing-claim",
    ],
    [
      "no sub",
      async () => ({ "cf-access-jwt-assertion": [await mint(key, { sub: undefined })] }),
      "missing-claim",
    ],
    [
      "empty sub",
      async () => ({ "cf-access-jwt-assertion": [await mint(key, { sub: "" })] }),
      "bad-subject",
    ],
    [
      "blank sub",
      async () => ({ "cf-access-jwt-assertion": [await mint(key, { sub: "  " })] }),
      "bad-subject",
    ],
    [
      "signed by another key with the same kid",
      async () => ({ "cf-access-jwt-assertion": [await mint(other)] }),
      "bad-signature",
    ],
    [
      "unknown kid",
      async () => ({ "cf-access-jwt-assertion": [await mint(other, {}, { kid: "k2" })] }),
      "unknown-key",
    ],
    [
      "alg none",
      () => {
        const payload = { iss: TEAM, aud: [AUD], sub: "user-1", iat: now(), exp: now() + 300 };
        return Promise.resolve({
          "cf-access-jwt-assertion": [`${b64({ alg: "none" })}.${b64(payload)}.`],
        });
      },
      "bad-algorithm",
    ],
    [
      "HS256",
      async () => {
        const token = await new SignJWT({ iss: TEAM, aud: [AUD], sub: "user-1" })
          .setProtectedHeader({ alg: "HS256", kid: "k1" })
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(new Uint8Array(32).fill(7));
        return { "cf-access-jwt-assertion": [token] };
      },
      "bad-algorithm",
    ],
    [
      "garbage",
      () => Promise.resolve({ "cf-access-jwt-assertion": ["not.a.jwt"] }),
      "malformed",
    ],
  ];

  it.each(cases)("PRD-001.R45: rejects %s", async (_name, headers, reason) => {
    const result = await auth(await headers());
    expect(result).toEqual({ ok: false, reason });
    expect(AUTH_REASONS).toContain(reason);
  });
});

describe("PRD-001.R29 key fetch", () => {
  it("fetches only the team certs URL and refuses redirects", async () => {
    const team = await teamKeys();
    const calls: { url: string; redirect: unknown }[] = [];
    const fakeFetch: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, redirect: init?.redirect });
      return Promise.resolve(Response.json(team.jwks));
    };
    const auth = createAccessAuthenticator({
      teamDomain: TEAM,
      audience: AUD,
      fetch: fakeFetch,
    });
    const result = await auth({ "cf-access-jwt-assertion": [await mint(team.privateKey)] });
    expect(result.ok).toBe(true);
    expect(calls).toEqual([{ url: `${TEAM}/cdn-cgi/access/certs`, redirect: "error" }]);
  });

  it("fails closed when the keys cannot be fetched", async () => {
    const team = await teamKeys();
    const auth = createAccessAuthenticator({
      teamDomain: TEAM,
      audience: AUD,
      fetch: () => Promise.reject(new TypeError("fetch failed")),
    });
    expect(await auth({ "cf-access-jwt-assertion": [await mint(team.privateKey)] })).toEqual({
      ok: false,
      reason: "keys-unavailable",
    });
  });

  it("refuses a team domain that is not an https origin", () => {
    for (const bad of ["http://example.com", "https://example.com/", "https://example.com/x", "x"]) {
      expect(() => teamIssuer(bad)).toThrow();
    }
    expect(certsUrl(TEAM).href).toBe(`${TEAM}/cdn-cgi/access/certs`);
    expect(() => createAccessAuthenticator({ teamDomain: TEAM, audience: "" })).toThrow();
  });
});
