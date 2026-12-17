# Verification — TASK-003 AC-13 benchmark

**Verifier:** implementing agent (S5); numbers from `npm run bench` on the Linux test host
**Subject:** 053a3f3 plus the `bench/` files of the commit adding this record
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

Content rules, 30 runs:

| Caller | Call | p50 ms | p95 ms | max ms |
| --- | --- | --- | --- | --- |
| owner | list `/` (cold, 1 run) | 2931 | 2931 | 2931 |
| owner | list `/` | 1749 | 2971 | 2994 |
| owner | search `the` | 918 | 1164 | 1231 |
| owner | search `quokkaberry` | 6088 | 9518 | 12865 |
| agent | list `/` (first call, 1 run) | 1691 | 1691 | 1691 |
| agent | list `/` | 1639 | 1820 | 2016 |
| agent | search `the` | 874 | 1009 | 1205 |
| agent | search `quokkaberry` | 6078 | 9580 | 9720 |

Memory with caches warm, after gc: RSS 263 MiB, heap 39 MiB, external 16
MiB. Results were as the rules require: owner lists 19 top folders
(`archive` hidden), agent 18 (`crypt` also hidden); `quokkaberry` 3 hits
for owner, 2 for agent (one is a draft).

Path-only rules (`--path-rules`: the same allows and `archive-hidden`, no
content selector; the 0.1 shape), 30 runs:

| Caller | Call | p50 ms | p95 ms | max ms |
| --- | --- | --- | --- | --- |
| owner | list `/` (cold, 1 run) | 212 | 212 | 212 |
| owner | list `/` | 139 | 169 | 172 |
| owner | search `the` | 377 | 449 | 464 |
| owner | search `quokkaberry` | 2959 | 4623 | 4712 |
| agent | list `/` | 140 | 158 | 162 |
| agent | search `the` | 393 | 474 | 516 |
| agent | search `quokkaberry` | 2993 | 5087 | 7798 |

Memory: RSS 183 MiB, heap 12 MiB. Even without content rules a full-scan
search misses 1 s at 10,000 notes; the base read path's opens dominate.

Stage breakdown (`--profile`), each stage alone over all 10,000 notes:

| Stage | ms | us per note |
| --- | --- | --- |
| walk candidates | 131 | 13 |
| open and judge each through the resolver, one at a time | 2569 | 257 |
| same, 16 at a time | 1066 | 107 |
| facts, cold, one batch | 1506 | 151 |
| facts, warm, one batch | 115 | 12 |
| coverage, warm, one batch | 138 | 14 |
| facts, warm, one call per note | 2253 | 225 |

CPU profile: about 35% idle (waiting on file I/O through the thread pool)
in every call; for the rare search a further 9% in `lstat` and its error
path, from `FactStore.#revalidate` statting absent `.gitattributes` files.

| Requirement | Evidence | Result | Notes |
| --- | --- | --- | --- |
| TASK-003 AC-13 | `npm run bench` on Linux, tables above | fail | every warm p95 is over 1 s; see Findings |

## Findings

Where the time goes, from the breakdown and profiles:

1. Search settles facts one note at a time
   (`CallerView.#decideAll` calls `FileAccess.opened([file])`), and each
   `FactStore.facts` call revalidates coverage by statting every attribute
   input and each ancestor's `.gitattributes`: 225 us per note against 12
   in one batch, about 2.1 s of the rare search.
2. Every candidate is opened through the resolver one at a time, each
   open re-walking its folders by descriptor: 257 us per note, about 2.5 s
   per full scan. Sixteen opens at a time take 107 us per note.
3. List defers every file whose decision needs content facts to a batch of
   256 before showing its folder, so the folder short-circuit
   (`entries.has`) never fires and list `/` opens nearly every note. With
   path-only rules the same list takes 169 ms p95.
4. Search judges every candidate by path for three actions and probes
   coverage for all of them before scanning, so a search that stops after
   50 hits still costs about 0.9 s (0.4 s with path-only rules).

Proposed fix, in one follow-up slice touching `src/view/caller-view.ts`,
`src/view/access.ts` and `src/resolver/` (outside S5's scope, which
excludes the views):

- Search: settle facts in batches of 256 as list does, and judge and probe
  candidates in sorted chunks so an early stop skips the rest (findings 1
  and 4; about -2.1 s on a full scan, most of the 0.9 s on an early stop).
- List: keep at most one pending file per entry and test the next file of
  that entry only when the pending one is refused (finding 3; list `/`
  falls to the path-only figure).
- Opens: a bounded pool of concurrent opens in list and search, and the
  walk's held folder descriptors reused for the file open (finding 2;
  about -1.5 s per full scan).

Estimated full-scan search after all three: walk 0.13 s, opens about 1.1
s at 16-way, facts 0.12 s, matching and path judging about 0.4 s: about
1.7 s, still over 1 s. Warm list `/` and early-stopping searches should
fall under 1 s. Meeting AC-13 for a full scan at 10,000 notes also needs cheaper
opens (fewer syscalls per file) or a different target; that is an owner
decision.

## Disposition

Rework required: AC-13 is not met. The benchmark and these numbers are
recorded; the fix needs its own slice.
