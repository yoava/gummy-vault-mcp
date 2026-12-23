# Plan — Gummy Vault MCP

Current roadmap and delivery state. Events Git cannot show go to
[the log](../records/log.md).

## Vision

A secure MCP server that lets AI agents read and use a folder of Markdown notes.

## Phases and roadmap

0.1.0 shipped 2026-12-16, 0.2.0 2026-12-18, 0.3.0 2026-12-20, 0.4.0
2026-12-22 (tags `v0.1.0` to `v0.4.0`). Current release: 0.4.0, general availability on
Linux and WSL 2 (owner W92 B), installed from the GitHub release source;
1.0.0 follows packaging and the other platforms (backlog items 1 and 10).

| Phase | 0.4.0 scope | Gate | Status |
| --- | --- | --- | --- |
| 1 Requirements | GA on Linux and WSL 2, no new feature (owner W92 B) | owner priority | done |
| 2 Design | no new ADR; owner W40 A, W93 A, W94 A rewrote ADR-003 and ADR-004 in place | owner decision | done |
| 3 Plan | TASK-014, TASK-016 to TASK-022 | review | done |
| 4 Build | TASK-014, TASK-016 to TASK-022, each with an independent review | per-slice acceptance | done |
| 5 Ship | split release pass, README and CHANGELOG for GA, tag `v0.4.0` | release pass clean; CI on Ubuntu, `macos-26`, `windows-2025`; owner yes | done (owner W95 A) |
| 6 Learn | review ADR-003's prediction | 2027-03-01 | planned |

## Backlog

Highest first. An item leaves in the commit that does it.

1. Platform follow-ups (ADR-004; Linux and WSL 2 landed in 0.3.0, TASK-005
   and TASK-006, folder walk TASK-015): an ADR-004 revision for the native addon (M2, W2) and CI on all three; a
   stateDir or key path spelled in another case or Unicode form than on
   disk is refused, where it could compare by file identity; Windows
   parity of a leading space before a device name (` NUL.md`, which
   Windows strips). WSL 2 detection reads the kernel release suffix, which a
   rebuilt kernel (`CONFIG_LOCALVERSION`) carries too, so a rebuild with a
   case-folding option passes as the stock kernel; the root allowlist
   still applies (interim review of TASK-005 S2). Development on macOS also fails `make verify` in the
   scaffold's gate scripts (upstream). On a Linux casefold folder
   (`chattr +F`), git-crypt attribute coverage is asked of the caller's
   spelling, so a variant of a covered path (default-ignorable
   characters; case too unless git's `core.ignorecase` is on) may read as
   uncovered: a `gitCrypt` limit would miss an unlocked note and a write
   skip the `required` check (TASK-027, not reproduced on such a volume).
   Two restriction gaps there need the same remedy (TASK-027 review L1,
   L2): NFC composes across a glob's literal and wildcard once an
   ignorable drops or a letter folds, so a limit `name: e*` misses
   `éx.md` asked for a restricted file named `e\u200B\u0301x.md`; and a
   `not` selector is decided on the spelling asked, so a limit
   `not: { path: [/shared/] }` lets `shared/x.md` open a folder named
   `Shared` or `sha\u00ADred`. No matching closes either: only the on-disk
   name tells which spelling is the file's. Refusing a casefold vault at
   start closes all three; probing coverage and matching under the
   on-disk name would too (owner decision).
2. Link scrubbing (R8) and attachment visibility (R49): denied targets
   leak through links once access rules hide files. Plan drafted on
   branch `r04-link-scrubbing` (TASK-008) with owner questions open.
4. Tags as viewers read them: an inline `#tag` inside fenced code counts
   today, so a restriction over `not` a tag misses a note whose tag sits
   only in code (0.2.0 Codex review A6). The tags scanner (TASK-009,
   branch `r04-tags`) needs round 7's review and an answer on whether to
   keep patching it shape by shape (W88).
5. Resolver hardening: an `openat2`/`renameat2` helper and directory
   anchors (ADR-001, ADR-002 residual risks); `fsync` of new folders'
   ancestors (TASK-002 W5). Also from the 0.2.0 Codex review: a
   folder move or delete racing a concurrent sync (A1, ADR-002
   limitation; with git-crypt, a covered file another program creates in
   the folder while its files are judged moves to an uncovered place,
   Grok review of TASK-022); bind mounts on the read side (A5); the
   `.gitattributes` fallback read, by absolute path, following a folder swapped for a
   symlink (A8). Codex final recheck: `--prev-config` is placed by a
   realpath and stat after it is opened, so a path swapped between them
   can pass; kept, as only the local operator starting the server can
   race it, outside the MCP threat model. Plan drafted on branch
   `r04-resolver` (TASK-011) with owner questions open.
6. Request limits: concurrency limit and refusal auditing; cache growth
   and enumeration bounds (0.1 reviews); rate limits (R31). From the
   0.2.0 Codex review: cancel the vault walk, git subprocesses and upload
   checks when a request ends or times out (F28, A4; upload checks are
   bounded under 5 s meanwhile); `diff`'s subject-by-email caller pairs
   stay quadratic (F21). Glob-cache memory grows with the number of
   `path:`/`name:` selectors, each matcher capped on its own (N2); a
   shared budget would bound the total. Plan drafted on branch
   `r04-limits` (TASK-010) with owner questions open.
7. Full-scan search speed (owner: optimize later): a file found only by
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
10. Publishing (D-03): the npm publish and the container image; the
   package contents and their smoke test are ADR-005. The publish step
   builds, runs the smoke test, then pack-checks the real tree.
12. Further evidence (R54); also a recorded read and write from the
   ChatGPT and Claude mobile apps (the 0.1.0 record covers web only).
13. Release-pass and TASK-006 review findings, highest first:
    - Low: the extension ehtml and the media type `text/rdf` pass the markup
      check; no source says a browser renders either as markup (unverified).
    - Low, after GA: the css checks in `src/upload/active.ts` scan with
      hand-written patterns, and TASK-019's reviews found four scanner gaps
      (case, quoting, escapes, white space). Screen a css tokenizer library
      (dependency policy, owner approval) to replace them.
    - Low (was Medium; 0.3.0's link and folder checks leave only an
      operator placing the configuration inside another instance's vault,
      which the README forbids): a note a caller wrote passes the owner
      check, as the server's user owns it (`src/config/config.ts:520`).
    - Low: a write into a nested repository or submodule is refused even
      without git-crypt; judge it with its own git instead (TASK-020). The
      refusal also tells an allowed writer a hidden `.git` is above the path.
    - Low (interim review of TASK-017, TASK-021): the socket and folder
      checks read owner, group and mode bits only, so an ACL is unseen: on
      Linux a default ACL on the socket folder naming another user, with
      `socketMode` 0o660, lets that user connect (set only by the owner or
      root). Reading ACLs needs xattr access Node lacks (dependency
      screen or ADR). On macOS, where a start is refused today, a new file
      takes its folder's group, which the pre-bind group check mispredicts.
    - Low: with write access to the socket folder (the server's own user),
      a socket swapped in at the path passes the post-bind mode and group
      checks, and when either check refuses a start, libuv's unlink on
      close removes whatever the path names (TASK-021); a fix needs the
      listening descriptor.
    - Low (Grok review of TASK-020): the git-crypt write guard trusts
      the repository's `filter.<name>.required`, so a clean filter that
      does not encrypt (`clean = cat`) passes, and it reads no global
      attributes (`~/.config/git/attributes`, a global
      `core.attributesFile`), so coverage set only there is judged none.
      Callers cannot write `.git`; both are the operator's setup.
    - Low: running as root passes the owner checks
      (`src/fs/owner.ts:14`).
    - Low: pin `ci.yml:17`; add a WSL 2 CI job; the root path is not
      judged like the configuration (`src/config/config.ts:612`);
      root-type on Docker Desktop.
    - Low: a start check instead of a per-write refusal when the
      git-crypt probe fails (TASK-020).
    - Low: the write check keeps git discovery cached, so a symlinked
      attribute or config file whose target changes is seen only after
      a restart (TASK-022).
    - Low: the write check keeps git discovery cached, so a `.git` made
      at the root while a repository above is cached is seen only after
      a restart (TASK-022).
    - Low: a file whose absolute path exceeds 4095 bytes, made outside
      the server, is listed but never read (the kernel path check fails);
      walk it as special (TASK-026). A vault inside git refuses a
      `coverage` batch holding it (TASK-031).
    - Low (Gemini, owner decision W104): a start with neither `stateDir`
      nor `--prev-config` checks no widenings and only warns
      (`src/cli.ts:309`); refusing it would fail closed.
14. Other-family security review owed (each had a Fable review): TASK-005
    S2, TASK-007, TASK-012, TASK-015 to TASK-019, TASK-021 (its group
    lookup; the socket checks had Gemini's entry review), TASK-023 to
    TASK-027. Codex reviewed the 0.4.0 range for documentation, tests and
    correctness, and declined vulnerability discovery; Gemini reviewed the
    HTTP entry of 0.4.0 (its two Lows fixed in TASK-025) and owes the path,
    policy and upload components; Grok reviewed TASK-020 and TASK-022 (no
    new must-fix; findings in items 5 and 13).
