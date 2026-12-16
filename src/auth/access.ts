import {
  createRemoteJWKSet,
  customFetch,
  errors,
  jwtVerify,
  type JWTVerifyGetKey,
} from "jose";
import type { Identity } from "../contracts.js";

/** Header Cloudflare Access sets on every request it lets through to the origin. */
export const ASSERTION_HEADER = "cf-access-jwt-assertion";

/** Fixed audit reasons for a failed authentication (R19, R25). */
export const AUTH_REASONS = [
  "missing-assertion",
  "duplicate-assertion",
  "malformed",
  "bad-algorithm",
  "bad-signature",
  "unknown-key",
  "ambiguous-key",
  "keys-unavailable",
  "bad-issuer",
  "bad-audience",
  "expired",
  "not-yet-valid",
  "missing-claim",
  "bad-claim",
  "bad-subject",
] as const;
export type AuthReason = (typeof AUTH_REASONS)[number];

export type AuthResult =
  | { readonly ok: true; readonly identity: Identity }
  | { readonly ok: false; readonly reason: AuthReason };

export type Authenticate = (
  headers: Readonly<Partial<Record<string, readonly string[]>>>,
) => Promise<AuthResult>;

export interface AccessOptions {
  /** Team domain, an https origin such as https://example.cloudflareaccess.com; also the issuer. */
  readonly teamDomain: string;
  /** Application audience (AUD) tag. */
  readonly audience: string;
  /** Key source for tests; defaults to the team's remote JWKS. */
  readonly keys?: JWTVerifyGetKey;
  /** Fetch used for the remote JWKS; redirects are always refused. */
  readonly fetch?: typeof fetch;
  /** Timeout for one JWKS fetch. */
  readonly timeoutMs?: number;
  /** Clock, for tests. */
  readonly now?: () => number;
}

/** Allowed clock skew for `iat`, in seconds. */
export const IAT_SKEW_SECONDS = 60;

/** The team domain as an issuer: an https origin with no path, query or trailing slash. */
export function teamIssuer(teamDomain: string): string {
  let url: URL;
  try {
    url = new URL(teamDomain);
  } catch {
    throw new Error("cloudflare.teamDomain must be an https origin");
  }
  if (url.protocol !== "https:" || url.origin !== teamDomain) {
    throw new Error("cloudflare.teamDomain must be an https origin with no path");
  }
  return url.origin;
}

/** The team's signing keys endpoint. */
export function certsUrl(teamDomain: string): URL {
  return new URL("/cdn-cgi/access/certs", teamIssuer(teamDomain));
}

/** Validates one Cloudflare Access assertion per request (R25, R27, R29). */
export function createAccessAuthenticator(options: AccessOptions): Authenticate {
  const issuer = teamIssuer(options.teamDomain);
  if (options.audience.length === 0) {
    throw new Error("cloudflare.audience must not be empty");
  }
  const audience = options.audience;
  const fetchImpl = options.fetch ?? fetch;
  const keys =
    options.keys ??
    createRemoteJWKSet(certsUrl(issuer), {
      timeoutDuration: options.timeoutMs ?? 5000,
      // R29: the only outbound call; a redirect would leave the configured issuer.
      [customFetch]: (url, init) => fetchImpl(url, { ...init, redirect: "error" }),
    });

  return async (headers) => {
    const values = headers[ASSERTION_HEADER];
    if (values === undefined || values.length === 0) {
      return { ok: false, reason: "missing-assertion" };
    }
    if (values.length !== 1) return { ok: false, reason: "duplicate-assertion" };
    const token = values[0];
    if (token === undefined || token === "") {
      return { ok: false, reason: "missing-assertion" };
    }
    try {
      const { payload } = await jwtVerify(token, keys, {
        algorithms: ["RS256"],
        issuer,
        audience,
        requiredClaims: ["exp", "iat", "sub"],
      });
      if (typeof payload.sub !== "string" || payload.sub.trim() === "") {
        return { ok: false, reason: "bad-subject" };
      }
      // jose checks a future iat only with maxTokenAge, and types but not finiteness.
      const nowSeconds = Math.floor((options.now ?? Date.now)() / 1000);
      const { iat, exp } = payload;
      if (!Number.isFinite(iat) || !Number.isFinite(exp)) return { ok: false, reason: "bad-claim" };
      if ((iat ?? 0) > nowSeconds + IAT_SKEW_SECONDS) return { ok: false, reason: "bad-claim" };
      // R60: Access sets email from the verified sign-in; a grant may name it instead of the subject.
      const email = typeof payload.email === "string" && payload.email !== "" ? payload.email : undefined;
      return { ok: true, identity: { issuer, subject: payload.sub, ...(email === undefined ? {} : { email }) } };
    } catch (error) {
      return { ok: false, reason: reasonFor(error) };
    }
  };
}

function reasonFor(error: unknown): AuthReason {
  if (error instanceof errors.JWTExpired) return "expired";
  if (error instanceof errors.JWTClaimValidationFailed) {
    if (error.reason === "missing") return "missing-claim";
    if (error.claim === "iss") return "bad-issuer";
    if (error.claim === "aud") return "bad-audience";
    if (error.claim === "nbf" && error.reason === "check_failed") return "not-yet-valid";
    if (error.claim === "sub") return "bad-subject";
    return "bad-claim";
  }
  if (error instanceof errors.JOSEAlgNotAllowed) return "bad-algorithm";
  if (error instanceof errors.JOSENotSupported) return "bad-algorithm";
  if (error instanceof errors.JWSSignatureVerificationFailed) return "bad-signature";
  if (error instanceof errors.JWKSNoMatchingKey) return "unknown-key";
  if (error instanceof errors.JWKSMultipleMatchingKeys) return "ambiguous-key";
  if (error instanceof errors.JWSInvalid || error instanceof errors.JWTInvalid) {
    return "malformed";
  }
  return "keys-unavailable";
}
