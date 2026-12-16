# ADR-001 — Release 0.1 architecture and runtime dependencies

**Status:** accepted (2026-12-16)

## Context

Release 0.1 serves PRD-001's P1 requirements: read-only list, search and
read over stateless MCP Streamable HTTP on a Unix socket, behind Cloudflare
Tunnel and Cloudflare Access managed OAuth, on a Linux host. The
constitution requires one path resolver that a concurrent rename or symlink
swap cannot escape, a fail-closed deny policy, per-identity authorization and
an audit log, and the dependency screen for every package added.

## Options considered

### A. MCP SDK, descriptor-anchored resolver (recommended)

- MCP layer: the official MCP TypeScript SDK 1.32.2, maintained by the
  protocol's authors; tracks spec revisions and connector negotiation;
  stateless Streamable HTTP is a supported mode. Pulls 99 runtime packages,
  among them express, hono and cross-spawn that the server never calls;
  each one passes the dependency screen.
- Resolver: each segment is opened as `/proc/self/fd/<dirfd>/<segment>`
  with `O_NOFOLLOW`, so every component is a final component; the opened
  file is then checked by `fstat` (regular, one link) and by reading its
  `/proc/self/fd` link back against the root. Pure Node. A directory
  already opened can be moved outside the root between steps; the
  read-back check then fails and the file is denied, unless it is moved
  back inside before the check (inferred: needs a writer racing inside the
  vault with sub-millisecond timing).

### B. Hand-written JSON-RPC subset, descriptor-anchored resolver

- No added packages for the protocol; about 300 lines covering
  initialize, tools/list and tools/call.
- Owns protocol conformance and version negotiation; a mismatch with a
  connector shows up only in the end-to-end test. Breaks design rule 3
  (mature library before new code).

### C. MCP SDK, `openat2` resolver through a native helper

- The kernel enforces containment for the whole path in one call, with
  `RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS`.
- Adds a native build (compiler on every install host, a binding to review)
  that cannot be screened and built tonight.

### Token validation, configuration, patterns

- jose 6.3.1 (no dependencies) for the Access assertion, against writing JWS
  verification: no credible alternative.
- yaml 2.9.1 (no dependencies; keeps comments for the P3 admin UI) against
  js-yaml (no comment round-trip).
- ignore 7.0.17 (no dependencies; gitignore semantics) against picomatch
  (not gitignore semantics). 7.0.18 is under 7 days old.

## Decision

- **MCP: the SDK (A over B).** Connector compatibility is the riskiest
  unknown of 0.1, and the SDK is the reference implementation; B saves the
  screen but moves that risk to the last hour. A fresh server and transport per POST,
  JSON responses, GET and DELETE answered 405, body capped before parsing.
- **Resolver: descriptor-anchored now (A over C); `openat2` in P2.** C
  cannot be built and reviewed tonight; A closes symlinks in every component
  and checks containment on the opened file. The residual race is listed under Consequences.
- **Runtime:** Node 26 `node:http`; no web framework.
- **Auth:** Cloudflare Access managed OAuth at the edge; the server verifies
  exactly one `Cf-Access-Jwt-Assertion` with jose: RS256 only, team issuer,
  application audience, `exp`, `iat` and non-empty `sub` required, team
  JWKS fetched without redirects. Identity is issuer plus subject.
- **Search:** an on-demand bounded scan through the resolver; no index, so
  nothing outlives a policy change (R11). An over-bound search fails rather
  than returning partial results.
- **Audit:** JSON lines on an append-only descriptor, mode 0600; denied paths
  as HMAC-SHA256 with a per-installation key kept outside the root.

Components, one job each: `resolver` opens vault files; `policy` decides
servable; `config` loads and validates YAML; `view` derives the caller's
view and enforces grants and bounds; `audit` writes records; `auth`
verifies the Access assertion; `http` and `mcp` carry the protocol;
`dryrun` reports the policy result to the operator.

Dependency screen (runtime, 2026-12-16): versions public at least 7 days
(SDK 2026-10-23, jose 2026-12-08, yaml 2026-09-11, ignore 2026-11-25); 99
runtime packages; `npm audit`: 0 vulnerabilities; `npm audit signatures`: 66
packages with verified attestations, the rest with registry signatures;
licenses MIT, ISC, BSD-2-Clause, BSD-3-Clause only; install scripts: none
in runtime packages, all installs run with `--ignore-scripts`. Not done
tonight: reading the added code of the 95 SDK transitive packages for
network, credential, file and code-execution reach; the server imports only
the SDK's server and Streamable HTTP modules (to be verified in review).

Validation: resolver tests on Linux (symlink in every component, swap during
open, hardlink, FIFO, socket, `..`); auth negatives (missing, duplicate,
wrong audience, wrong issuer, expired, no subject, wrong algorithm); paired
vaults that differ only in denied files give identical responses; Codex
review of resolver, policy, view, audit and auth; connector end to end
through the documented Cloudflare deployment.

## Consequences

- Easier: connector compatibility; no native build; one process.
- Harder: 99 packages to keep current; Dependabot carries them.
- Risk accepted for 0.1: the resolver race in option A (impact 4,
  probability 1, score 4) until P2 adds `openat2`.
- Locked in: Linux-only serving; Cloudflare Access as the only 0.1 issuer.
- Open: the SDK code-reach review; the `openat2` helper; generic OIDC (P2).
