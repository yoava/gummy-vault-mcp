# Verification — TASK-003 AC-13 benchmark

**Verifier:** implementing agent (S5b); numbers from `npm run bench` on the Linux test host
**Subject:** the S5b commit revising this record (4490a7c plus its changes); first measured by S5 on 053a3f3
**Date:** 2026-12-17

## Scope

TASK-003 AC-13: warm list and search over a 10,000-note vault with
property and tag selectors stay under 1 s at p95 on Linux.

Machine: x86-64 laptop class, Intel Core i7-1165G7 (4 cores, 8 threads),
32 GB RAM, Linux 7.0, temp folder on an ext-family file system, git
2.53.0, Node 26.15.0, default libuv thread pool (4). Reproduce with `npm
run bench` (add `-- --path-rules` or `-- --profile`).

Fixture (`bench/fixture.ts`, seed 20261217): 10,000 Markdown notes, 13.6
MiB, in 200 leaf folders under 20 top folders; frontmatter `title`,
`status`, `priority`, `tags`, and `sensitive: true` on 198; inline
`#topic/...` tags, `#private` on 103; 57 with a duplicate key (unknown
facts); 500 under `/archive/`; 500 under `/crypt/`, covered by
`filter=git-crypt` in a fresh git repository (plaintext, as on an unlocked
checkout).

Rules (`bench/run.ts`): the ADR-003 example (`owner-all`, `sensitive-ro`,
`archive-hidden`, `crypt-names`, `no-agent-moves`), an `agent` allow for
list, search and read, a tag limit `private-hidden` (`tag: [private]`,
`limit: {}`) and a property limit `drafts-owner` (`status: draft`, owner
only). Callers: `owner` and `agent`. The tools are built by `wiring.tools`
with the file audit, as the server does. Each caller: one cold list of `/`,
two discarded lists, then 30 timed runs each of list `/`, search `the`
(common; stops at the default 50 hits) and search `quokkaberry` (in 3
notes; scans the whole vault).

## Evidence

Content rules, 30 runs (S5 figures on 053a3f3 in brackets):

| Caller | Call | p50 ms | p95 ms | max ms |
| --- | --- | --- | --- | --- |
| owner | list `/` (cold, 1 run) | 657 [2931] | 657 | 657 |
| owner | list `/` | 342 [1749] | 457 [2971] | 531 |
| owner | search `the` | 222 [918] | 284 [1164] | 341 |
| owner | search `quokkaberry` | 2449 [6088] | 2880 [9518] | 4031 |
| agent | list `/` (first call, 1 run) | 567 [1691] | 567 | 567 |
| agent | list `/` | 438 [1639] | 511 [1820] | 572 |
| agent | search `the` | 228 [874] | 280 [1009] | 282 |
| agent | search `quokkaberry` | 2610 [6078] | 3634 [9580] | 3815 |

Memory with caches warm, after gc: RSS 266 MiB, heap 38 MiB, external 23
MiB. Results were as the rules require: owner lists 19 top folders
(`archive` hidden), agent 18 (`crypt` also hidden); `quokkaberry` 3 hits
for owner, 2 for agent (one is a draft).

Path-only rules (`--path-rules`: the same allows and `archive-hidden`, no
content selector; the 0.1 shape), 30 runs:

| Caller | Call | p50 ms | p95 ms | max ms |
| --- | --- | --- | --- | --- |
| owner | list `/` (cold, 1 run) | 408 [212] | 408 | 408 |
| owner | list `/` | 245 [139] | 282 [169] | 289 |
| owner | search `the` | 180 [377] | 214 [449] | 251 |
| owner | search `quokkaberry` | 1748 [2959] | 2134 [4623] | 2222 |
| agent | list `/` | 236 [140] | 289 [158] | 292 |
| agent | search `the` | 170 [393] | 191 [474] | 202 |
| agent | search `quokkaberry` | 1752 [2993] | 1943 [5087] | 2042 |

Memory: RSS 204 MiB, heap 12 MiB. The path-only list is slower than S5
measured; not traced, as it stays far under the target.

Stage breakdown (`--profile`), each stage alone over all 10,000 notes:

| Stage | ms | us per note |
| --- | --- | --- |
| walk candidates | 148 | 15 |
| open and judge each through the resolver, one at a time | 2486 | 249 |
| same, 16 at a time | 1180 | 118 |
| facts, cold, one batch | 1699 | 170 |
| facts, warm, one batch | 154 | 15 |
| coverage, warm, one batch | 109 | 11 |
| facts, warm, one call per note | 2324 | 232 |

CPU profile of one owner search `quokkaberry` (3067 ms sampled, profiler
on): idle 6.5%, so the full scan is now CPU bound. Self time: access
decisions 0.7 s (selectors 369 ms, `ignore` globs 168 ms, rules 161 ms:
three path decisions per candidate, then up to three on full facts);
case folding for matching 380 ms (`fold`, once per line of 13.6 MiB);
file opens and reads about 0.6 s (descriptor open, close, read, fstat and
the resolver around them); program and garbage collection about 0.4 s.

| Requirement | Evidence | Result | Notes |
| --- | --- | --- | --- |
| TASK-003 AC-13 | `npm run bench` on Linux, tables above | fail | warm list and early-stopping search pass; a full-scan search misses; see Findings |

## Findings

What changed since S5, in measured order:

1. The S3 fix round already settled search facts in batches with one
   coverage probe per request and judged a list folder's files one at
   first, doubling per round (b113b24: list `/` 531 and 671 ms p95, search
   `the` 849 and 982 ms, `quokkaberry` about 4.0 s).
2. A denial by restrictions that read no content is final from the path
   (review 3 V2), so `archive/` is never opened: list `/` 430 and 593 ms.
3. Search judges and probes candidates in path-ordered chunks doubling
   from 256, so an early stop skips the rest: search `the` 331 and 313 ms.
4. List and search keep up to 16 opens in flight (`OPEN_CONCURRENCY`),
   settled in order; the window starts at one and doubles per result, so
   a call stopping after its first file opens no other: `quokkaberry` 2.9
   and 3.6 s p95, list `/` 457 and 511 ms.

List keeps the doubling quota rather than strictly one file per folder
entry at a time: one at a time costs a facts call per hidden file (500
rounds for `crypt` as agent), and the review 3 F5 test bounds those calls.

A full-scan search still misses 1 s. Remaining cost per stage, from the
profile above: decisions 0.7 s, folding 0.4 s, opens and reads 0.6 s,
runtime 0.4 s. Reusing the walk's folder descriptors for the file open
removes two opens and two closes of about ten calls per file: at most
about 0.25 s of the 0.6 s, not enough to close a gap of 1.5 s or more, so
it was not done. Meeting AC-13 for a full scan at 10,000 notes needs
cheaper decisions (path facts folded once per path rather than per
selector, in `selectors.ts`), a whole-text pre-check before per-line
folding, and fewer syscalls per open together, or a different target;
that is an owner decision. No content index or cache was added.

## Disposition

Accepted: AC-13 as revised by the owner (W21, 2026-12-17) is met: warm
list and early-stopping search under 1 s, full-scan search (2.9 to 3.6 s
p95 with content rules, 1.9 to 2.1 s path-only) under 5 s. The remaining
speedups are plan backlog item 7.
