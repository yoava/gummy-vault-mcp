# Plan — Gummy Vault MCP

Current roadmap and delivery state. Events Git cannot show go to
[the log](../records/log.md).

## Vision

A secure MCP server that lets AI agents read and use a folder of Markdown notes.

## Phases and roadmap

0.1.0 shipped 2026-12-16 (tag `v0.1.0`). Current release: 0.2.0, access
rules (ADR-003) first. Next release (owner W19): cross-platform interim,
ADR-004 M0 and W0.

| Phase | 0.2.0 scope | Gate | Status |
| --- | --- | --- | --- |
| 1 Requirements | PRD-001 P2, CHG-002 folded | human PRD approval | done |
| 2 Design | ADR-003 access rules | human ADR approval | done (W17) |
| 3 Plan | TASK-003 access rules, sliced | Codex plan review | done (Gemini) |
| 4 Build | slices with evidence and independent review | per-slice acceptance | done |
| 5 Ship | release PR into protected `main`, tag `v0.2.0` | owner merge or standing yes | in progress |
| 6 Learn | review ADR-003's prediction | 2027-03-01 | planned |

| Phase | Next release (W19) scope | Gate | Status |
| --- | --- | --- | --- |
| 1 Requirements | backlog item 1, owner priority 2026-12-17; no PRD change | owner priority | done |
| 2 Design | ADR-004 M0 and W0 | human ADR approval | done (2026-12-17) |
| 3 Plan | TASK-006 hardening (H1 before TASK-005 S2), TASK-005 cross-platform interim | plan review by another model family | done (Codex) |
| 4 Build | slices with evidence and independent review | per-slice acceptance | in progress |
| 5 Ship | recorded WSL 2 run, release PR into protected `main`, tag | WSL 2 run and the `macos-26` and `windows-2025` jobs pass; owner merge or standing yes | planned |

## Backlog

Highest first. An item leaves in the commit that does it.

1. Runs on macOS, Linux and Windows (owner priority 2026-12-17: a
   working product before another feature). ADR-004 accepted 2026-12-17:
   macOS unsupported until a native addon (M0), Windows through WSL 2
   (W0). TASK-005 (planned, next release W19) refuses macOS and native
   Windows at start, adds the WSL root allowlist and the recorded WSL 2
   run, and checks the configuration, `--prev-config`, audit files and
   stateDir against the root by file identity, closing the
   case-insensitive mount gap (WSL drvfs `/mnt/c`: realpath keeps the
   given case, so a differently cased path inside the root passes).
   TASK-006 landed ADR-004 Order of work step 1 (platform-neutral
   fail-closed fixes), the configuration owner, mode and path check, and
   the socket mode bound; TASK-015 extended that folder walk to
   `stateDir` and the audit key. After it: a one-link check on the
   configuration and accepted-state reads (TASK-005 AC-5's boundary), then an ADR-004 revision for the
   native addon (M2, W2) and CI on all three; a stateDir or key path spelled in another case or Unicode form than on
   disk is refused, where it could compare by file identity; Windows parity of a leading
   space before a device name (` NUL.md`, which Windows strips). Development on macOS also fails `make verify` in the
   scaffold's gate scripts (upstream).
2. Link scrubbing (R8) and attachment visibility (R49): denied targets
   leak through links once access rules hide files.
3. Writes under git-crypt paths: require `filter.git-crypt.required` or
   refuse (ADR-003 open item; a clear-text commit is possible).
4. Tags as viewers read them: an inline `#tag` inside fenced code counts
   today, so a restriction over `not` a tag misses a note whose tag sits
   only in code (0.2.0 Codex review A6).
5. Resolver hardening: an `openat2`/`renameat2` helper and directory
   anchors (ADR-001, ADR-002 residual risks); `fsync` of new folders'
   ancestors (TASK-002 W5). Also from the 0.2.0 Codex review: a
   folder move or delete racing a concurrent sync (A1, ADR-002
   limitation); bind mounts on the read side (A5); the `.gitattributes`
   fallback read, by absolute path, following a folder swapped for a
   symlink (A8). Codex final recheck: `--prev-config` is placed by a
   realpath and stat after it is opened, so a path swapped between them
   can pass; kept, as only the local operator starting the server can
   race it, outside the MCP threat model.
6. Request limits: concurrency limit and refusal auditing; cache growth
   and enumeration bounds (0.1 reviews); rate limits (R31). From the
   0.2.0 Codex review: cancel the vault walk, git subprocesses and upload
   checks when a request ends or times out (F28, A4; upload checks are
   bounded under 5 s meanwhile); `diff`'s subject-by-email caller pairs
   stay quadratic (F21). Glob-cache memory grows with the number of
   `path:`/`name:` selectors, each matcher capped on its own (N2); a
   shared budget would bound the total.
7. Full-scan search speed (owner: optimize later): fold each path once
   per request; check the whole text before line-by-line matching; skip
   the EOF read when the post-read stat matches; a file found only by
   name with every decision final by path is read whole just for the
   vault's size, link and path checks, which a stat-only probe could do.
   Target 1 s at 10k notes may need an index (ADR). A hidden subtree
   slows a refusal and can turn an empty search into a time-limit answer,
   which tells hidden from missing (0.2.0 Codex review A3); a visibility
   index would close both. A file found only by name counts its bytes
   toward `searchBytes`, so a limit answer tells a caller with `list` and
   `search` whether files it cannot read cross that bound (Codex final
   recheck A3); the read stays because `list` hides text that is not
   UTF-8, and response time shows size anyway. Codex final recheck holds
   that these timing and size signals tell denied from missing, against
   the constitution's rule that the two look the same; the next
   access-rules task decides it.
8. Content type check (R50). Codex final recheck partials, each
   harmless or bounded today: PDF inflate work after a failed layer (F32;
   bounded at a few times the budget, and a damaged content stream must
   still pass), tokens before `/First` and duplicate object stream members
   (F33; every decoded byte is scanned, every definition checked); ODF
   `mimetype` read outside the inflate budget (F11; capped at 256 bytes)
   and template paths above the package (F11; LibreOffice writes them);
   the OPC relationship namespace and full officeDocument URI (F16; they
   only pick the main part). False refusals accepted in that round: a
   CDATA- or comment-wrapped style sheet and a `<` in css (media ranges);
   a `|` in any Office `value` or `val`; gzip (emz, svgz) and other
   unsigned ODF members; any INDIRECT formula; a manifest with a DOCTYPE
   (macOS textutil's ODT, refused before too). Accepted with TASK-007: a
   `|` or `'#` inside a string of a formula holding `[`; in markup, any
   URL with a scheme or host in a loading attribute or css `url()`
   (`url(https:` in prose included), a `data:` URL other than an image,
   font or media, and an external link after a tag holding a quoted `>`;
   a file naming `/Linearized` whose first `endobj` is not followed by a
   cross-reference section. Accepted with TASK-012: a css string starting
   like a scheme or host after anything but a name, a number, `=` or a
   comment's start, where a name ending in `ltr` or `rtl` (`myrtl`)
   counts as those keywords (`content: "Note: "`, such a quoted URL in a
   comment,
   a quote closing an inline svg attribute after `)`); a `url()` after
   `@namespace` past a style sheet's first `{`, where a reader ignores
   it; a css file holding a C0 control character other than tab, line
   feed, form feed or carriage return, or DEL (C1 controls such as
   U+0085 pass); a non-text type configured as markup or css, whose
   bytes are then refused as invalid UTF-8; such a string in any markup
   attribute value (`title="Source: 'https://example.com/'"`). Word field attributes are looked up by local
   name, conservative since duplicate local names are refused;
   namespace-aware lookup is open (Codex final recheck, F7); white space
   wider than Word's in field codes (`office.ts`) and in a relationship's
   trimmed `TargetMode` are unreviewed for the less-refusing direction
   (Fable, round I).
9. Other ways in: stdio (R18), OIDC issuers (R26), static tokens (R28).
10. Packaging for publish (D-03): `bin`, `files` allowlist, tarball smoke
   test, npm and container image.
12. Further evidence (R54); also a recorded read and write from the
   ChatGPT and Claude mobile apps (the 0.1.0 record covers web only).
13. Release-pass and TASK-006 review findings, highest first:
    - High: a write handle opened before `chmod 600` on the configuration
      survives it (`src/config/config.ts:428`); the docs should say to
      replace the file, not chmod it.
    - Medium: the audit log's folder is never judged
      (`src/config/config.ts:542`, `src/audit/file-audit.ts:35`); add the
      check.
    - Medium: the socket's group is not checked under a setgid folder
      (`src/http/listen.ts:66`).
    - Medium: `chmod` after bind follows a link swapped into a replaceable
      folder (`src/http/listen.ts:81`).
    - Medium: a note a caller wrote can be passed as the configuration, as
      the server's user owns it (`src/config/config.ts:431`).
    - Medium: a PDF `startxref` followed by a comment passes without
      `rebuildable()` (`src/upload/pdf.ts:254`).
    - Medium: `dry-run` builds no writer (`src/wiring.ts:82`), so it checks
      no `mv` for `writes: true` and prints "start would accept" where
      `serve` fails after creating the audit log and key (`src/cli.ts:332`).
    - Low: `hostRefusal` passes freebsd and the like; refuse `platform !==
      "linux"` before any audit file is created (`src/cli.ts:145`).
    - Low: `audit.file` or `audit.keyFile` may equal the accepted-state or
      configuration file (`src/config/config.ts:544`,
      `src/config/accepted.ts:106`).
    - Low: `location` folds `..` past a missing name
      (`src/fs/trusted-path.ts:168`); `walk` takes no absolute check
      (`src/fs/trusted-path.ts:62`); no test file.
    - Low: messages for a `stateDir` with a trailing slash
      (`src/config/config.ts:714`), `socketMode: 0660`
      (`src/config/config.ts:274`), and an `http.origins` trailing slash,
      which never matches (`src/config/config.ts:136`).
    - Low: upload accepts `use href="data:image/svg+xml..."`, `.xsl` and
      `.shtml` types, and a dns-prefetch meta (`src/upload/active.ts:58`,
      `:9`, `:250`).
    - Low: running as root passes the owner checks
      (`src/fs/owner.ts:14`); a `close()` rejection hides the refusal
      (`src/config/config.ts:452`); a missing descendant is reported
      before the unsafe folder (`src/fs/trusted-path.ts:149`).
    - Low: pin `ci.yml:17`; add a WSL 2 CI job; the root path is not
      judged like the configuration (`src/config/config.ts:528`);
      root-type on Docker Desktop.
