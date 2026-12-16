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
| 3 Plan | TASK-003 access rules, sliced | Codex plan review | in progress |
| 4 Build | slices with evidence and independent review | per-slice acceptance | planned |
| 5 Ship | release PR into protected `main`, tag `v0.2.0` | owner merge or standing yes | planned |
| 6 Learn | review ADR-003's prediction | 2027-03-01 | planned |

## Backlog

Highest first. An item leaves in the commit that does it.

1. Access rules (ADR-003; R5-R7, R10-R12, R46, R51, R56, R61-R64):
   TASK-003. Today a `**` grant serves unlocked git-crypt notes.
2. Link scrubbing (R8) and attachment visibility (R49): denied targets
   leak through links once access rules hide files.
3. Writes under git-crypt paths: require `filter.git-crypt.required` or
   refuse (ADR-003 open item; a clear-text commit is possible).
4. Resolver hardening: an `openat2`/`renameat2` helper and directory
   anchors (ADR-001, ADR-002 residual risks); `fsync` of new folders'
   ancestors (TASK-002 W5).
5. Request limits: concurrency limit and refusal auditing; cache growth
   and enumeration bounds (0.1 reviews); rate limits (R31).
6. Content type check (R50).
7. Other ways in: stdio (R18), OIDC issuers (R26), static tokens (R28).
8. Packaging for publish (D-03): `bin`, `files` allowlist, tarball smoke
   test, npm and container image.
9. Community files and README template (D-04).
10. Further evidence (R54).
