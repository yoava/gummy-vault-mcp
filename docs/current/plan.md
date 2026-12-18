# Plan — Gummy Vault MCP

Current roadmap and delivery state. Events Git cannot show go to
[the log](../records/log.md).

## Vision

A secure MCP server that lets AI agents read and use a folder of Markdown notes.

## Phases and roadmap

0.1.0 shipped 2026-12-16 (tag `v0.1.0`). Current release: 0.2.0, access
rules (ADR-003) first.

| Phase | 0.2.0 scope | Gate | Status |
| --- | --- | --- | --- |
| 1 Requirements | PRD-001 P2, CHG-002 folded | human PRD approval | done |
| 2 Design | ADR-003 access rules | human ADR approval | done (W17) |
| 3 Plan | TASK-003 access rules, sliced | Codex plan review | done (Gemini) |
| 4 Build | slices with evidence and independent review | per-slice acceptance | done |
| 5 Ship | release PR into protected `main`, tag `v0.2.0` | owner merge or standing yes | in progress |
| 6 Learn | review ADR-003's prediction | 2027-03-01 | planned |

## Backlog

Highest first. An item leaves in the commit that does it.

1. Runs on macOS, Linux and Windows (owner priority 2026-12-17: a
   working product before another feature; the release after 0.2.0,
   owner W19). Serving is Linux-only today
   (ADR-001: the resolver anchors on `/proc/self/fd`); needs an ADR for a
   macOS and a Windows resolver and writer with the same guarantees, then
   CI on all three. Development on macOS also fails `make verify` in the
   scaffold's gate scripts (upstream). On a case-insensitive Linux mount
   (WSL drvfs `/mnt/c`) realpath keeps the given case, so the
   outside-root checks for the configuration, `--prev-config`, audit
   files and stateDir miss a differently cased path inside the root.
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
   (macOS textutil's ODT, refused before too). Word field attributes are looked up by local
   name, conservative since duplicate local names are refused;
   namespace-aware lookup is open (Codex final recheck, F7).
9. Other ways in: stdio (R18), OIDC issuers (R26), static tokens (R28).
10. Packaging for publish (D-03): `bin`, `files` allowlist, tarball smoke
   test, npm and container image.
11. Community files and README template (D-04).
12. Further evidence (R54); also a recorded read and write from the
   ChatGPT and Claude mobile apps (the 0.1.0 record covers web only).
