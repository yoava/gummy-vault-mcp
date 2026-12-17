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
| 4 Build | slices with evidence and independent review | per-slice acceptance | in progress |
| 5 Ship | release PR into protected `main`, tag `v0.2.0` | owner merge or standing yes | planned |
| 6 Learn | review ADR-003's prediction | 2027-03-01 | planned |

## Backlog

Highest first. An item leaves in the commit that does it.

1. Access rules (ADR-003; R5-R7, R10-R12, R46, R51, R56, R61-R64):
   TASK-003. Today a `**` grant serves unlocked git-crypt notes.
2. Runs on macOS, Linux and Windows (owner priority 2026-12-17: a
   working product before another feature; the release after 0.2.0,
   owner W19). Serving is Linux-only today
   (ADR-001: the resolver anchors on `/proc/self/fd`); needs an ADR for a
   macOS and a Windows resolver and writer with the same guarantees, then
   CI on all three. Development on macOS also fails `make verify` in the
   scaffold's gate scripts (upstream). On a case-insensitive Linux mount
   (WSL drvfs `/mnt/c`) realpath keeps the given case, so the
   outside-root checks for the configuration, `--prev-config`, audit
   files and stateDir miss a differently cased path inside the root.
3. Link scrubbing (R8) and attachment visibility (R49): denied targets
   leak through links once access rules hide files.
4. Writes under git-crypt paths: require `filter.git-crypt.required` or
   refuse (ADR-003 open item; a clear-text commit is possible).
5. Resolver hardening: an `openat2`/`renameat2` helper and directory
   anchors (ADR-001, ADR-002 residual risks); `fsync` of new folders'
   ancestors (TASK-002 W5).
6. Request limits: concurrency limit and refusal auditing; cache growth
   and enumeration bounds (0.1 reviews); rate limits (R31).
7. Full-scan search speed (owner: optimize later): fold each path once
   per request; check the whole text before line-by-line matching; skip
   the EOF read when the post-read stat matches; a file found only by
   name with every decision final by path is read whole just for the
   vault's size, link and path checks, which a stat-only probe could do.
   Target 1 s at 10k notes may need an index (ADR).
8. Content type check (R50).
9. Other ways in: stdio (R18), OIDC issuers (R26), static tokens (R28).
10. Packaging for publish (D-03): `bin`, `files` allowlist, tarball smoke
   test, npm and container image.
11. Community files and README template (D-04).
12. Further evidence (R54).
