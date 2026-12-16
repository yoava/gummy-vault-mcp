# PRD-001 — Gummy Vault MCP v1

**Status:** draft

## Problem

People keep their knowledge in folders of Markdown notes and want AI agents to
read and add to them. Some notes in the same folder must never reach an agent:
notes marked private, encrypted files, credentials kept in a note. Existing MCP
servers for note folders give an agent the whole folder, or filter with checks
spread across each tool, so every tool is a separate way to leak a note. A
survey of candidate servers (owner research, 2026-12-16) found none with a
name-based deny list, git-crypt detection, a per-call audit log and audited
writes together; the one offering OAuth over HTTP was an untested single-commit
repository.

The MCP authorization specification of 2026-07-28 requires protected resource
metadata (RFC 9728) and audience-bound tokens (RFC 8707), and hosted AI
assistants connect over OAuth only, so a server reachable from them needs a
correct resource-server implementation.

## Users and jobs

- **Operator:** runs the server for a folder of notes. Decides which files are
  servable, who may connect, and what each identity may do; checks afterwards
  what agents read and wrote.
- **Agent client:** an AI assistant connected over MCP (stdio for local agents,
  Streamable HTTP for hosted ones). Lists, searches and reads notes, and, when
  allowed, creates or appends to them.
- **Sample setups:** a Markdown folder, including an Obsidian vault (works
  with; unofficial, not endorsed by Obsidian), served to Claude or ChatGPT
  (works with; unofficial, not endorsed by Anthropic or OpenAI).

## Requirements

Each requirement carries a priority for release slicing:

- **P1:** needed in any release: resolver, deny policy, read tools, stdio,
  audit.
- **P2:** needed for network use: HTTP, authentication, authorization, rate
  limits.
- **P3:** completes v1: writes, built-in authorization server, admin UI,
  packaging.

"Servable" means inside a configured root, of an allowed file type, and not
denied by the deny policy. "The server" is the gummy-vault-mcp system.

### Files and the resolver

- **PRD-001.R1** — One path resolver. Priority: P1.
  - The server shall reach the filesystem only through one path resolver,
    used by every tool, index, transport and the admin UI.
- **PRD-001.R2** — Root containment. Priority: P1.
  - WHEN a request names a path, the server shall resolve it beneath a
    configured root folder, with an open that a concurrent rename or symlink
    swap cannot move outside that root.
  - IF a path resolves outside every configured root, THEN the server shall
    answer as it answers for a missing file.
- **PRD-001.R3** — File types. Priority: P1.
  - IF the target is a symlink, a file with more than one hard link, a
    special file, or a type outside the configured file types, THEN the
    server shall deny it.
- **PRD-001.R4** — Check at access time. Priority: P1.
  - WHEN the server reads or writes a file, the server shall evaluate the
    policy in force at that moment against the file it actually opened.

### Deny policy

- **PRD-001.R5** — Name rules. Priority: P1.
  - WHERE name patterns are configured, the server shall deny every file
    with a path segment that matches a pattern, comparing after NFC
    normalization and case folding.
  - WHEN a name pattern contains an emoji, the server shall match that emoji
    with or without a following variation selector.
- **PRD-001.R6** — Git-crypt files. Priority: P1.
  - The server shall deny every file whose content starts with the git-crypt
    header.
  - The server shall deny every path that a git-crypt filter rule in a
    `.gitattributes` file under the root covers.
- **PRD-001.R7** — Frontmatter and tags. Priority: P1.
  - WHERE frontmatter or tag rules are configured, the server shall deny
    every note whose frontmatter property or tag matches a rule.
  - IF a note's frontmatter cannot be parsed, THEN the server shall deny the
    note.
- **PRD-001.R8** — Link scrubbing. Priority: P1.
  - WHEN the server returns note content or a snippet, the server shall
    replace the target of every link and embed that resolves to a denied file
    with text that reveals neither the file's name nor its path.
- **PRD-001.R9** — Fail closed. Priority: P1.
  - IF the server cannot evaluate a policy rule for a file, THEN the server
    shall deny the file.
  - IF the policy configuration is invalid at startup or reload, THEN the
    server shall refuse to serve and report the configuration error.
- **PRD-001.R10** — Denied looks missing. Priority: P1.
  - The server shall give a caller the same response for a denied file as
    for a missing file, on every surface.
- **PRD-001.R11** — Filter before use. Priority: P1.
  - The server shall apply the deny policy before a file enters an index, a
    ranking, a snippet, an error message, a log record or an admin view.
  - WHEN the policy changes, the server shall discard index entries and
    caches built under the previous policy before it answers the next
    request.
- **PRD-001.R12** — A grant never overrides a denial. Priority: P1.
  - The server shall deny a file the deny policy denies, whatever the
    caller's scopes and path patterns allow.

### Read tools

- **PRD-001.R13** — List. Priority: P1.
  - WHEN a caller lists a folder, the server shall return only servable
    entries and folders that contain at least one servable entry.
- **PRD-001.R14** — Search. Priority: P1.
  - WHEN a caller searches, the server shall return matches and snippets
    from servable files only.
- **PRD-001.R15** — Read. Priority: P1.
  - WHEN a caller reads a servable file, the server shall return its content
    and a revision identifier for that content.
- **PRD-001.R16** — Dry run. Priority: P1.
  - WHEN the operator identity asks whether a path is servable, the server
    shall report servable or denied and name the rule that decided.
  - IF any other identity calls the dry-run tool, THEN the server shall
    answer as it answers for a missing file.
- **PRD-001.R17** — Read-only annotation. Priority: P1.
  - The server shall mark list, search, read and dry run as read-only in
    their MCP tool annotations.

### Local transport

- **PRD-001.R18** — Stdio. Priority: P1.
  - WHEN started in stdio mode, the server shall serve MCP over standard
    input and output as the one identity the operator configures.
  - IF a stdio request asks to act as another identity, THEN the server
    shall refuse the request.

### Audit

- **PRD-001.R19** — Audit every call. Priority: P1.
  - WHEN the server handles a call, the server shall append one JSON line to
    the audit log with time, identity, tool, path, byte count, outcome and
    reason.
  - IF a call touched a denied file, THEN the server shall record the rule
    type that denied it and omit the file's name and path.
- **PRD-001.R20** — Audit integrity. Priority: P1.
  - The server shall write no credential and no note content to the audit
    log, and offer no tool or endpoint that alters or deletes audit records.

### Transparency

- **PRD-001.R21** — Plain disclosure. Priority: P1.
  - The project documentation shall state what the server reads, stores,
    logs and sends, per mode and per optional module.

### Network transport and authentication

- **PRD-001.R22** — Streamable HTTP. Priority: P2.
  - WHEN started in HTTP mode, the server shall serve stateless MCP
    Streamable HTTP on a Unix socket or a loopback address.
  - IF HTTP mode is configured with any other listen address, THEN the
    server shall refuse to start.
- **PRD-001.R23** — Authentication required. Priority: P2.
  - WHEN a request reaches a protected endpoint without a valid token, the
    server shall answer 401 with a `WWW-Authenticate` header that points to
    its protected resource metadata.
  - The server shall leave only the discovery and sign-in endpoints
    unauthenticated, in every mode, tests and demos included.
- **PRD-001.R24** — Protected resource metadata. Priority: P2.
  - The server shall publish protected resource metadata per RFC 9728,
    naming its resource identifier and the configured authorization servers.
- **PRD-001.R25** — Token validation. Priority: P2.
  - WHEN a request carries a token, the server shall accept it only if its
    signature verifies against the issuer's keys and its issuer, audience,
    expiry and subject all match the configuration.
  - IF any token check fails, THEN the server shall answer 401 and audit the
    failed check.
  - The server shall never forward a caller's token to another service.
- **PRD-001.R26** — OIDC issuers. Priority: P2.
  - WHERE a generic OIDC issuer is configured, the server shall validate its
    tokens against the keys published at the issuer's JWKS endpoint.
- **PRD-001.R27** — Cloudflare Access. Priority: P2.
  - WHERE Cloudflare Access is configured, the server shall validate the
    `Cf-Access-Jwt-Assertion` header against the team's keys and the
    application audience.
- **PRD-001.R28** — Static bearer tokens. Priority: P2.
  - WHILE static bearer tokens are disabled, which is the default, the
    server shall reject every static bearer token.
  - WHERE static bearer tokens are enabled, the server shall store each
    token only as a hash with its scopes, expiry and revocation state.
  - IF a static token arrives anywhere but the `Authorization` header, THEN
    the server shall reject the request.
- **PRD-001.R29** — Outbound calls. Priority: P2.
  - The server shall make outbound network calls, redirects included, only
    to the token-issuer endpoints the operator configures.

### Authorization and limits

- **PRD-001.R30** — Per-identity grants. Priority: P2.
  - WHEN an authenticated identity calls a tool, the server shall allow the
    call only if the identity's scopes include the tool's scope and its path
    patterns cover the path.
- **PRD-001.R31** — Rate limits. Priority: P2.
  - WHEN an identity exceeds its configured request rate, the server shall
    reject its further calls with a rate-limit error until the window resets
    and audit each rejection.
- **PRD-001.R32** — Configuration changes. Priority: P2.
  - The server shall change policy, grants and tokens only through the
    operator's configuration or the authenticated admin surface, and audit
    every change.

### Writes

- **PRD-001.R33** — Writes off by default. Priority: P3.
  - WHILE writes are disabled, which is the default, the server shall not
    offer any write tool.
- **PRD-001.R34** — Create. Priority: P3.
  - WHEN a caller creates a file at a servable path where no file exists,
    the server shall write it atomically.
  - IF a file already exists at the path, THEN the server shall refuse
    without changing it.
- **PRD-001.R35** — Append. Priority: P3.
  - WHEN a caller appends to a servable file, the server shall add the text
    to the end of the file atomically.
- **PRD-001.R36** — Replace with revision check. Priority: P3.
  - WHEN a caller replaces a servable file with the revision identifier it
    read, the server shall replace the content atomically.
  - IF the file's current revision differs from the caller's, THEN the
    server shall refuse with a conflict and leave the file unchanged.
- **PRD-001.R37** — Writes keep the policy. Priority: P3.
  - IF a write would add or remove a name, frontmatter or tag marker that a
    deny rule matches, THEN the server shall refuse the write.
- **PRD-001.R38** — No delete or move. Priority: P3.
  - The server shall offer no tool that deletes, moves or renames a file.
- **PRD-001.R39** — Post-write command. Priority: P3.
  - WHERE a post-write command is configured, the server shall run it after
    each successful write with the written path as an argument.
  - IF the post-write command fails, THEN the server shall keep the write
    and audit the failure.

### Built-in authorization server

- **PRD-001.R40** — Optional authorization server. Priority: P3.
  - WHERE the built-in authorization server is enabled, the server shall run
    it as a separate module that signs users in with passkeys.
  - WHERE the built-in authorization server is enabled, the server shall
    require PKCE with S256, exact redirect URI matches, the `iss` response
    parameter and tokens bound to the requested resource.

### Admin UI

- **PRD-001.R41** — Local admin UI. Priority: P3.
  - WHERE the admin UI is enabled, the server shall serve it on a loopback
    address only, behind its own sign-in, and audit every admin action.
- **PRD-001.R42** — Admin views. Priority: P3.
  - WHEN the operator opens the admin UI, the server shall show servable
    files, connections, the audit log, denied requests without denied names,
    and token and policy administration.

### Packaging

- **PRD-001.R43** — Container image. Priority: P3.
  - The container image shall run as a non-root user on a read-only root
    filesystem, with the note folder as its only writable mount when writes
    are enabled.
- **PRD-001.R44** — Deploy examples. Priority: P3.
  - The project documentation shall include deploy examples for a sandboxed
    systemd unit, a cloudflared Unix-socket ingress, Cloudflare Access
    managed OAuth, and connector setup for the works-with clients, all using
    `example.com` and the sample vault.

### Verification

- **PRD-001.R45** — Release evidence. Priority: P1.
  - The release gate shall run leak tests on every surface, path fuzzing of
    the resolver, authentication negative tests (wrong audience, wrong
    issuer, expired token, replay) and MCP conformance tests for the
    transports the release ships.

## Non-goals

- Delete, move or rename tools: a mistaken agent call cannot destroy or hide
  notes.
- Running or proxying any third-party service: the server is a resource
  server; issuers are configured, not bundled (the optional built-in
  authorization server excepted).
- Deploying on the maintainer's own server: a deployment is operator
  configuration, outside this repository.
- Semantic or vector search: plain text search covers the jobs above; an
  embedding service would add an outbound data path.
- Editing note metadata (frontmatter, tags) through dedicated tools: writes
  go through create, append and replace, under the same policy.
- Serving binary attachments in v1 unless the open question on file types
  decides otherwise.

## Security and privacy

- **Sensitive data:** note content and names, including notes the deny policy
  protects; tokens, token hashes and passkey credentials; the audit log.
- **Trust boundaries:** caller to transport (stdio process boundary or HTTP
  with a token); transport to resolver; resolver to filesystem; admin UI
  (loopback, own sign-in); outbound calls to configured issuers only;
  post-write command (the operator's code, with the operator's reach,
  documented as such).
- **Credentials:** secrets live outside the repository at
  `~/.config/gummy-vault-mcp/env`; static tokens are stored hashed; tokens
  never appear in logs or audit records.
- **Retention:** the audit log grows append-only; rotation and retention are
  operator configuration (open question for defaults). The server keeps no
  copy of note content beyond in-memory indexes, which a policy change
  discards.
- **Export and deletion:** the audit log is a JSON-lines file the operator
  owns; deleting the server's state directory removes tokens, indexes and
  authorization-server data.

## Failure and recovery

- **Invalid input:** malformed paths, oversize requests and unknown tools
  fail with an error that names no denied file; the call is audited.
- **Policy or configuration errors:** fail closed; the server does not start,
  or stops serving on a bad reload, and reports the error to the operator.
- **Concurrent changes:** a file renamed, replaced or re-marked during a call
  is judged by what was opened; a stale revision on replace returns a
  conflict, safe to retry after a fresh read.
- **Interruption:** atomic writes leave either the old or the new content,
  never a partial file; a crash during a write leaves no temporary file
  inside the served folder.
- **Duplicates:** a repeated create fails as "exists"; a repeated append
  appends twice, so clients retry appends only after a read.
- **Degraded issuer:** if an issuer's keys cannot be fetched, tokens that
  need them are rejected and cached keys are used only until they expire.
- **Post-write command failure:** the write stays; the failure is audited.
- **Audit log failure:** if the audit record cannot be written, the call is
  refused.

## Open questions

- **Release slicing (owner):** proposed 0.1 read-only stdio with the full deny
  policy (P1), 0.2 HTTP and authentication (P2), 1.0 writes, built-in
  authorization server, admin UI and container image (P3). Confirm or
  reorder.
- **Default deny patterns (owner):** ship the lock emoji and "sensitive" name
  patterns as defaults, or ship none and document them as an example.
- **Default excluded folders (owner):** whether `.git`, `.obsidian` and other
  dot-folders are excluded by default.
- **Servable file types (owner):** Markdown only, or also canvas, plain text
  and attachments.
- **Dry run access (owner):** R16 limits it to the operator identity; confirm,
  or name a scope for it.
- **Create over a content-denied file (needs clarification):** R34 refuses
  when a file exists, which tells the caller a file exists even when a
  git-crypt or frontmatter rule denies it; choose between accepting that,
  refusing create in folders that hold denied files, or another rule.
- **Denied paths in the audit log (owner):** R19 omits them; decide whether a
  keyed hash of the path may be kept so the operator can correlate repeated
  attempts.
- **Listen address in the container (needs clarification):** R22 allows only a
  Unix socket or loopback; a container port needs another address inside the
  container network.
- **Admin UI sign-in method (owner):** passkeys like the built-in
  authorization server, or another method.
- **Post-write command result (owner):** whether the caller sees the command's
  failure or only the successful write.
- **Defaults for limits (owner):** rate limits, maximum file size for read
  and write, audit log rotation and retention.
