# PRD-001 — Gummy Vault MCP

**Status:** accepted (2026-12-16)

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

- **P1:** release 0.1, uploads (R65) in 0.2: resolver, dot-folder skip,
  file-type allowlist, read tools, writes (create, edit, move, delete to
  trash, upload), per-action permissions, Streamable HTTP behind
  Cloudflare Access, per-identity grants, audit, bounds, configuration.
  No access rules beyond grants.
- **P2:** access rules (allow, limit and deny over path, name, git-crypt,
  frontmatter, tag and extension selectors; roles; explain and diff), link
  scrubbing, attachment visibility, content type checks, other ways in: stdio, generic OIDC
  issuers, static tokens, rate limits.
- **P3:** completes 1.0: post-write command, built-in authorization
  server, admin UI, packaging.

Planned releases (owner, 2026-12-16): 0.1 ships P1 except uploads over
HTTP behind Cloudflare Access; 0.2 adds uploads and access rules, and
later 0.x releases the rest of P2 (plan backlog); 1.0 adds P3.

"Servable" means inside a configured root, allowed by the include and
exclude patterns and by the file-type rule, and not denied by the deny
policy. "Unavailable" means not servable to this caller, for any reason:
missing, denied, excluded, or outside the caller's grants. "The server" is
the gummy-vault-mcp system.

### Files and the resolver

- **PRD-001.R1** — One path resolver. Priority: P1.
  - The server shall reach files under a configured root only through one
    path resolver, used by every tool, index and transport.
- **PRD-001.R2** — Root containment. Priority: P1.
  - WHEN a request names a path, the server shall resolve it beneath a
    configured root folder, with an open that a concurrent rename or symlink
    swap cannot move outside that root.
  - IF a path resolves outside every configured root, THEN the server shall
    answer as it answers for a missing file.
- **PRD-001.R3** — File types. Priority: P1.
  - The server shall serve only files whose extension is in the configured
    type allowlist, with the media type the allowlist gives.
  - The server shall return text media types as text and other media types
    as bytes, and leave bytes out of text search.
  - The project shall ship a default allowlist of Markdown, plain text,
    canvas and JSON as text, and common image formats and PDF as bytes.
  - IF the target is a symlink, a file with more than one hard link, or a
    special file, THEN the server shall deny it.
- **PRD-001.R50** — Content type check. Priority: P2.
  - IF a file's content does not match the media type its extension gives,
    THEN the server shall deny the file.
- **PRD-001.R4** — Check at access time. Priority: P1.
  - WHEN the server reads or writes a file, the server shall evaluate the
    policy in force at that moment against the file it actually opened.

### Access rules

- **PRD-001.R5** — Name rules. Priority: P2.
  - The server shall ship with no name rules; an operator states them as
    limit or deny rules over `name` or `path` selectors (R61, R62).
- **PRD-001.R6** — Git-crypt files. Priority: P2.
  - The server shall never serve, search or edit content that starts with
    the git-crypt header.
  - The example configuration shall limit git-crypt-covered files to no
    actions through a `gitCrypt` selector (R62).
- **PRD-001.R7** — Frontmatter and tags. Priority: P2.
  - WHERE frontmatter or tag rules are configured, the server shall apply
    them as limit or deny rules over `property` and `tag` selectors (R61,
    R62).
  - IF a note's frontmatter cannot be parsed, THEN the server shall treat
    its property and tag facts as unknown (R62).
- **PRD-001.R49** — Attachments. Priority: P2.
  - WHEN a caller reaches a file in the configured attachment folders, the
    server shall treat it as servable only if it passes the access rules and
    a Markdown note servable to that caller links to or embeds it.
  - The server shall apply the same scrubbing to canvas files as to
    Markdown files, before serving them.
- **PRD-001.R8** — Link scrubbing. Priority: P2.
  - WHEN the server returns or indexes a Markdown file, the server shall
    replace every Markdown link, wikilink and embed, alias included, whose
    target is unavailable to the caller with one fixed text, the same for
    every unavailable reason.
- **PRD-001.R9** — Fail closed. Priority: P1.
  - IF the server cannot evaluate a policy rule for a file, THEN the server
    shall deny the file.
  - IF the policy configuration is invalid at startup or reload, THEN the
    server shall refuse to serve and report the configuration error.
- **PRD-001.R10** — Denied looks missing. Priority: P2.
  - The server shall give a caller the same response for a denied file as
    for a missing file, on every surface.
- **PRD-001.R11** — Filter before use. Priority: P2.
  - The server shall apply the access rules before a file enters an index, a
    ranking, a snippet, an error message, a log record or an admin view.
  - WHEN the policy changes, the server shall discard index entries and
    caches built under the previous policy before it answers the next
    request.
- **PRD-001.R55** — Dot folders. Priority: P1.
  - The server shall skip every file or folder whose name starts with `.`,
    before or after its default-ignorable code points are removed.
- **PRD-001.R56** — Hidden content. Priority: P2.
  - WHERE a matching limit keeps `list` and not `read` for a caller, the
    server shall list and find by name the file and withhold its content
    from read, search and snippets.
- **PRD-001.R46** — Include and exclude patterns. Priority: P2.
  - WHERE include or exclude paths are configured, the server shall apply
    them as allow rules and as limits keeping nothing over `path`
    selectors (R61, R62).
- **PRD-001.R51** — One caller view. Priority: P2.
  - The server shall derive every listing, search result, ranking, count,
    snippet, cursor and response field only from the files servable to that
    caller, after scrubbing.
- **PRD-001.R12** — No allow overrides a limit or deny. Priority: P2.
  - The server shall deny an action that a matching limit does not keep
    for the caller or a matching deny names for the caller, whatever
    allows match.
- **PRD-001.R61** — Access rules. Priority: P2.
  - The server shall allow an action on a file only if an allow rule
    matching the file grants it to the caller, every limit rule matching
    the file keeps it for the caller, and no deny rule matching the file
    names it for the caller.
  - The server shall evaluate rules without regard to their order.
  - WHEN a caller is named by no entry of a matching limit, the server
    shall deny every action on the file.
  - WHEN several entries of one limit name a caller, the server shall keep
    for that caller only the actions common to them.
  - The server shall let a rule name principals and roles; a role lists
    principals.
- **PRD-001.R62** — Selectors. Priority: P2.
  - The server shall pick files by path glob, final name, frontmatter
    property, tag (frontmatter `tags` and inline `#tag`), git-crypt
    coverage or header, and extension, combined with all, any and not.
  - The server shall accept a rule's selector written inline in the rule
    or as the name of a selector defined once and reused.
  - The server shall compare paths and names after NFC normalization.
  - WHEN a limit or deny selector is checked, the server shall match the
    exact path, its case-folded form, or its skeleton: case-folded with
    every default-ignorable code point removed, as a Linux casefold folder
    compares names.
  - WHEN an allow selector is checked, the server shall match only a path
    whose exact and case-folded forms both match.
  - IF a limit or deny uses `?` in a path or name glob, directly or
    through a named selector, THEN the server shall refuse to start.
  - IF a rule's path glob holds more than three `**` segments, directly or
    through a named selector, THEN the server shall refuse to start.
  - WHEN a selector contains an emoji, the server shall match that emoji
    with or without a following variation selector.
  - IF a selector's fact cannot be evaluated for a file, THEN the server
    shall treat every limit and deny using it as matching and every allow
    using it as not matching.
  - IF a rule uses git-crypt coverage and the coverage probe fails at
    startup, THEN the server shall refuse to start.
- **PRD-001.R63** — No write sheds a restriction. Priority: P2.
  - WHEN a write would make a limit or deny that matches the file stop
    matching it, the server shall refuse the write.
- **PRD-001.R64** — Explain and diff. Priority: P2.
  - The server shall provide local commands that name the rules deciding
    a caller's action on a path, and that list every widening between two
    configurations.
  - The server shall count as a widening, beside each structural widening
    of the rules, writes turned on, a type added to `types` or served as
    another media type, an extension newly uploadable from `bytes` (R65),
    a raised `bounds.fileBytes`, `bounds.responseBytes`,
    `bounds.requestBytes` or effective upload bound
    `min(bounds.uploadBytes, bounds.fileBytes)`, an origin added to
    `http.origins`, and any change of `root`, `cloudflare.teamDomain` or
    `cloudflare.audience`.
  - IF the last accepted state lacks one of these settings, THEN the
    server shall read it as none or zero.
  - WHEN the server starts with or reloads a configuration that widens
    access over the last accepted one, the server shall load it only if it
    carries the acknowledgement `diff` printed for it.

### Read tools

- **PRD-001.R13** — List. Priority: P1.
  - WHEN a caller lists a folder, the server shall return only servable
    entries and folders that contain at least one servable entry.
- **PRD-001.R14** — Search. Priority: P1.
  - WHEN a caller searches, the server shall return matches and snippets
    from servable files only.
- **PRD-001.R15** — Read. Priority: P1.
  - WHEN a caller reads a servable file, the server shall return its
    content.
- **PRD-001.R16** — Dry run. Priority: P1.
  - WHEN the operator runs the dry-run command on the server's machine, the
    server shall list every servable file and the count of denied files per
    rule type, without naming a denied file.
  - The server shall offer dry run only as a local command, not as an MCP
    tool.
- **PRD-001.R17** — MCP surface. Priority: P1.
  - The server shall offer list, search and read marked read-only, the
    write tools marked as changing data and, for move and delete,
    destructive, and no resources, resource templates or subscriptions.

### Local transport

- **PRD-001.R18** — Stdio. Priority: P2.
  - WHEN started in stdio mode, the server shall serve MCP over standard
    input and output as the one identity the operator configures.
  - IF a stdio request asks to act as another identity, THEN the server
    shall refuse the request.

### Audit

- **PRD-001.R19** — Audit every call. Priority: P1.
  - WHEN the server handles a call, the server shall append one JSON line to
    the audit log with time, identity, tool, path, returned byte count,
    outcome and a reason from a fixed list.
  - WHEN a call names a path that the policy denies, the server shall record
    the rule type and an HMAC of the root identity and root-relative path,
    with a key kept outside the root, in place of the path.
  - IF the server cannot append the audit record, THEN the server shall not
    return a read's result; a write that already committed is reported as
    committed, with the audit failure flagged (ADR-002).
- **PRD-001.R20** — Audit integrity. Priority: P1.
  - The server shall write no credential, no raw call arguments and no note
    content to the audit log, and offer no tool or endpoint that alters or
    deletes audit records.

### Transparency

- **PRD-001.R21** — Plain disclosure. Priority: P1.
  - The project documentation shall state what the server reads, stores,
    logs and sends, per mode and per optional module.

### Network transport and authentication

- **PRD-001.R22** — Streamable HTTP. Priority: P1.
  - WHEN started in HTTP mode, the server shall serve stateless MCP
    Streamable HTTP on a Unix socket or a loopback address.
  - IF HTTP mode is configured with any other listen address, THEN the
    server shall refuse to start, unless the operator sets the explicit
    non-loopback option and authentication is configured.
  - IF a request carries an `Origin` header that is not configured, THEN
    the server shall answer 403.
- **PRD-001.R23** — Edge authentication. Priority: P1.
  - WHEN the public MCP endpoint receives a request, the Cloudflare
    deployment shall require an `Authorization: Bearer` access token issued
    by Cloudflare Access managed OAuth for that endpoint.
  - The documentation shall state which endpoints the edge leaves open for
    OAuth discovery and sign-in.
- **PRD-001.R24** — Discovery. Priority: P1.
  - WHEN a client sends an unauthenticated request to the public MCP
    endpoint, the deployment shall answer 401 with a `WWW-Authenticate`
    challenge or a well-known protected resource metadata document (RFC
    9728) whose `resource` equals the public MCP endpoint URL.
- **PRD-001.R25** — Origin token validation. Priority: P1.
  - WHEN the server receives a request in Cloudflare mode, the server shall
    accept it only with exactly one `Cf-Access-Jwt-Assertion` whose
    signature verifies against the team's keys and whose issuer, audience,
    time claims and subject match the configuration.
  - IF any check fails, THEN the server shall answer 401 and audit the
    failed check.
  - The server shall never forward a caller's token to another service.
- **PRD-001.R26** — OIDC issuers. Priority: P2.
  - WHERE a generic OIDC issuer is configured, the server shall validate its
    tokens against the keys published at the issuer's JWKS endpoint.
- **PRD-001.R27** — Identities. Priority: P1.
  - The server shall key every grant and audit identity by the verified
    issuer and subject.
- **PRD-001.R28** — Static bearer tokens. Priority: P2.
  - WHILE static bearer tokens are disabled, which is the default, the
    server shall reject every static bearer token.
  - WHERE static bearer tokens are enabled, the server shall store each
    token only as a hash with its scopes, expiry and revocation state.
  - IF a static token arrives anywhere but the `Authorization` header, THEN
    the server shall reject the request.
- **PRD-001.R29** — Outbound calls. Priority: P1.
  - The server shall make outbound network calls, redirects included, only
    to the token-issuer endpoints the operator configures.

### Authorization and limits

- **PRD-001.R30** — Per-identity grants. Priority: P1.
  - WHEN an authenticated identity calls a tool, the server shall allow the
    call only if the identity's grant includes the tool and its path
    patterns cover the path.
  - IF an identity has no grant, THEN the server shall answer 403 without
    reading any file.
  - WHERE a configuration uses the 0.1 grant format, the server shall
    convert each grant to an allow rule at load and report a warning.
- **PRD-001.R31** — Rate limits. Priority: P2.
  - WHEN an identity exceeds its configured request rate, the server shall
    reject its further calls with a rate-limit error until the window resets
    and audit each rejection.
- **PRD-001.R52** — Bounds. Priority: P1.
  - The server shall bound request size, file size, response size, search
    work and request time, each configurable.
- **PRD-001.R32** — Configuration changes. Priority: P1.
  - The server shall change policy, grants and tokens only through the
    operator's configuration file or the authenticated admin UI, and audit
    every change.

### Writes

- **PRD-001.R33** — Writes off by default. Priority: P1.
  - WHILE writes are disabled, which is the default, the server shall not
    offer any write tool.
- **PRD-001.R34** — Create. Priority: P1.
  - WHEN a caller creates a file at a servable path where no file exists,
    the server shall write it atomically.
  - IF a file already exists at the path, THEN the server shall refuse
    without changing it, also when the access rules deny that file.
  - The documentation shall state that write refusals reveal, at names the
    caller supplied, what the access rules hide: a file at a create or move
    target; a file where the caller named a folder in a create or move
    path; that a folder being moved or deleted holds a file hidden from the
    caller; and that a folder over the entry or size bound of a move or
    delete exists.
- **PRD-001.R35** — Append. Priority: P1.
  - WHEN a caller appends to a servable file, the server shall add the text
    to the end of the file atomically.
- **PRD-001.R36** — Replace with revision check. Priority: P1.
  - WHILE writes are enabled, the server shall return with each read a
    revision identifier derived from the content it returned.
  - WHEN a caller replaces a servable file with the revision identifier it
    read, the server shall replace the content atomically.
  - IF the file's current revision differs from the caller's, THEN the
    server shall refuse with a conflict and leave the file unchanged.
- **PRD-001.R37** — Writes keep the policy. Priority: P1.
  - IF a write would add or remove a name, frontmatter or tag marker that a
    deny rule matches, THEN the server shall refuse the write.
- **PRD-001.R38** — Delete and move are reversible. Priority: P1.
  - The server shall offer no tool that removes file content or moves onto
    an existing path; delete and move follow R58 and R59, and replace
    follows R36.
- **PRD-001.R57** — Edit. Priority: P1.
  - WHEN a caller replaces one exact string that occurs once in a servable
    text file, with the revision identifier it read, the server shall
    replace that occurrence atomically.
  - IF the string occurs zero times or more than once, or the revision
    differs, THEN the server shall refuse and leave the file unchanged.
- **PRD-001.R58** — Move and rename. Priority: P1.
  - WHEN a caller moves a servable file or folder to a servable path where
    nothing exists, the server shall move it.
  - IF anything exists at the target path, THEN the server shall refuse
    without changing either path.
- **PRD-001.R59** — Delete to trash. Priority: P1.
  - WHEN a caller deletes a servable file or folder, the server shall move
    it into the vault's `.trash/` folder, keeping its path there, and never
    remove its content.
- **PRD-001.R60** — Per-action permissions. Priority: P1.
  - WHEN an identity calls a tool, the server shall allow it only if the
    identity's grant lists that action (list, search, read, create, edit,
    move, delete) or `*`; `edit` covers replace (R36), passage edit (R57)
    and append (R35), and `move` covers rename.
  - The server shall let a grant name its identity by the token's
    verified `email` claim instead of its subject.
  - WHEN an operation touches several paths, the server shall allow it only
    if the grant's path patterns cover every one: both ends of a move, and
    a folder and everything under it.
- **PRD-001.R65** — Upload files. Priority: P1.
  - WHEN writes are enabled and a caller creates a file with base64
    `bytes` instead of `content`, the server shall write the decoded bytes
    under create's rules (R34, R37, R60, R63, ADR-003 G10), audited with
    the byte count and media type and never the content.
  - The server shall accept an upload only for an extension on its
    built-in safe-type allowlist that `types` maps to one of that type's
    media types and, when `uploadTypes` is set, that `uploadTypes` names.
  - IF `uploadTypes` names an extension that is not uploadable, THEN the
    server shall refuse to start.
  - WHERE a configuration in the 0.1 grant format sets no `uploadTypes`,
    the server shall accept no upload.
  - The server shall never write a file whose name has a script,
    macro-enabled, add-in or legacy binary Office, archive, disk image,
    installer, executable, interpreter script or shortcut extension, by
    create from `content` or `bytes`, edit or move, whatever `types` or
    `uploadTypes` list.
  - IF a write's target name holds a bidirectional control character, or
    a folder it makes or moves ends in a macOS bundle extension that runs
    code, THEN the server shall refuse the write.
  - WHEN the server refuses an upload, the server shall leave the vault
    unchanged and answer and audit a reason the caller can act on.
  - IF the bytes are not strict standard base64, or decoded exceed
    `bounds.uploadBytes` or `bounds.fileBytes`, THEN the server shall
    refuse the create.
  - IF the decoded bytes lack their type's signature, are not valid UTF-8
    for svg, html, htm or css or for a type configured as markup or css,
    or are an svg without an `<svg>` root element, THEN the server shall
    refuse the create.
  - IF svg, html, htm or css, xht, xhtml or xml text, or text of an
    extension configured as css, html or xml, written from `bytes`, from
    `content`, as an edit's result or by a move from another extension (whose file must
    pass the new extension's content check, the upload check for an
    uploadable type), or an svg part of an Office file, holds what runs
    script or navigates once a browser opens it (a script, frame, plugin,
    base, handler, portal or foreignObject element, an xml-stylesheet
    instruction, an event handler, form action or refresh, a
    `javascript:`, `vbscript:` or HTML `data:` URL, a DTD internal subset
    or entity or attribute-list declaration, a control character, or a
    css expression, behavior or binding), or loads a resource from
    elsewhere once opened (a URL with a scheme or host in a
    resource-loading attribute, in an `href` outside an `a` or `area` tag,
    or in a css `url()`, `@import` or string where the css grammar takes
    a URL, custom properties and markup attribute values included; an
    `xml:base`), THEN
    the server shall refuse the write.
  - IF an Office upload (docx, xlsx, pptx, odt, ods, odp) is not a
    strictly structured ZIP whose local entries match its central
    directory one to one and contiguously, lacks the main part its
    extension names, or has an XML part that is not UTF-8 or holds a DTD
    or entity declaration, a part of a kind its declared type and place do
    not permit, a relationship to a part its type does not fit, or a link
    outside the package, THEN the server shall refuse the create.
  - IF an Office upload carries a macro, a macro sheet, a VBA project,
    ActiveX, an add-in, an attached template, a mail merge, an OLE object or altChunk,
    an embedded part that is neither an image nor an xlsx or docx passing
    this check one level deep, an external relationship other than a
    hyperlink, an external hyperlink to anything but an http, https or
    mailto URL, a PowerPoint action other than a slide jump, custom show,
    media or none, a Word field not on the safe-field list or nested in
    any but IF, = or COMPARE (a field's code read from WordprocessingML
    text alone, each field lying within one scope (any element not
    WordprocessingML, a content control, a table cell) and one tracked
    change or none), an ADDIN field payload holding a link other
    than http or https, an external workbook link (part, relationship or
    link element), a spreadsheet
    connection, query table or data source, a formula calling WEBSERVICE,
    RTD, CALL, REGISTER, DDE, IMAGE, HYPERLINK or INDIRECT, using DDE's
    `|` form, naming another document (`'<url>'#`) or workbook, or holding
    text beside markup (an element-only formula is checked on its joined
    text),
    an XML part over 1,000,000 tags, or an OpenDocument event listener,
    script, macro folder, OLE object, applet, plugin or DDE link, THEN the
    server shall refuse the create.
  - IF a PDF upload names, anywhere in its raw bytes or in any decoded
    object or cross-reference stream (strings and comments included), or
    in the decodable leading Flate layers of any other stream that is not
    image or font program data, JavaScript, a launch, remote or embedded go-to, submit-form or
    import-data action, additional actions, embedded files, rich media,
    XFA or a `javascript:` URI, holds a URI value the check cannot read,
    is encrypted, has an object or cross-reference stream that does not
    decode completely or object streams nested more than four deep, has a
    cross-reference chain from its last `startxref`, and in a linearized
    file from its first-page section, whose in-use entries
    do not all resolve to object headers outside strings or to object
    stream members of the entry's own object number, has no readable
    chain while it defines an object twice or holds object or
    cross-reference streams, or has streams or object headers that PDF
    readers could frame differently, THEN the server shall refuse the
    create.
  - IF a check would inflate more than four times `min(bounds.uploadBytes,
    bounds.fileBytes)` or exceed its fixed work per byte read, THEN the
    server shall refuse the create.
  - The server shall return an svg from `read` as text, never as an image.
  - The server shall return vault content only inside JSON MCP responses
    marked `X-Content-Type-Options: nosniff`, never as a page.
- **PRD-001.R39** — Post-write command. Priority: P3.
  - WHERE a post-write command is configured, the server shall run it after
    each successful write with the written path as an argument.
  - IF the post-write command fails, THEN the server shall keep the write,
    report success with a flag that the post-write command failed, without
    the command's output, and audit the failure.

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
    address only, and audit every admin action.
  - WHEN the server starts with the admin UI enabled, the server shall print
    a one-time sign-in token to the operator's terminal and accept it once
    to start an admin session.
- **PRD-001.R42** — Admin views. Priority: P3.
  - WHEN the operator opens the admin UI, the server shall show servable
    files, connections, the audit log, denied requests without denied names,
    and token and policy administration.

### Packaging

- **PRD-001.R43** — Container image. Priority: P3.
  - The container image shall run as a non-root user on a read-only root
    filesystem, with the note folder as its only writable mount when writes
    are enabled.
- **PRD-001.R44** — Cloudflare deploy example. Priority: P1.
  - The project documentation shall include a deploy example for a
    cloudflared Unix-socket ingress with Cloudflare Access managed OAuth and
    connector setup for the works-with clients, using `example.com` and the
    sample vault.
- **PRD-001.R48** — Other deploy examples. Priority: P3.
  - The project documentation shall include a deploy example for a
    sandboxed systemd unit and for the container image.

### Configuration

- **PRD-001.R47** — YAML configuration. Priority: P1.
  - The server shall read its configuration from one YAML file at start and
    audit the configuration it loaded.
  - The project shall ship an example configuration file that documents
    every option in comments.
- **PRD-001.R53** — Configuration edits keep comments. Priority: P3.
  - WHEN the admin UI changes the configuration, the server shall keep the
    file's comments and order.

### Verification

- **PRD-001.R45** — Release evidence. Priority: P1.
  - The release gate shall run leak tests that compare two sample vaults
    differing only in denied files on every surface, authentication
    negative tests (missing, wrong audience, wrong issuer, expired) and an
    end-to-end test in which a works-with connector signs in through the
    documented Cloudflare deployment and lists, searches and reads the
    sample vault.
- **PRD-001.R54** — Further evidence. Priority: P2.
  - The release gate shall run path fuzzing of the resolver, MCP
    conformance tests and a timing test for denied versus missing files.
  - The release gate shall verify that the documented agent workload
    completes within the default bounds and that an over-limit request ends
    with the documented error.

## Non-goals

- Removing file content or overwriting a path: delete goes to the trash
  and move never overwrites, so a mistaken call is undoable.
- Running or proxying any third-party service: the server is a resource
  server; issuers are configured, not bundled (the optional built-in
  authorization server excepted).
- Deploying on the maintainer's own server: a deployment is operator
  configuration, outside this repository.
- Semantic or vector search: plain text search covers the jobs above; an
  embedding service would add an outbound data path.
- Editing note metadata (frontmatter, tags) through dedicated tools: writes
  go through create, append and replace, under the same policy.

## Security and privacy

- **Sensitive data:** note content and names, including notes the access rules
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
- **Audit log failure:** if the audit record cannot be written, a read is
  refused; a committed write is reported as committed, with the audit failure
  flagged.

## Open questions

None for the owner; answers recorded 2026-12-16. Phase 2 decides the
libraries for YAML parsing (with comment round-trip) and glob matching.
