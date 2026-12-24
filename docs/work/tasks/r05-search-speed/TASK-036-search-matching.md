---
status: active
release: r05-search-speed
number: 036
size: S
prd: PRD-001.R46, PRD-001.R56
---

# TASK-036 — Faster full-scan matching

## Spec

Two items of plan backlog 7, with results and refusals unchanged.

- AC-1: a matching file name is folded at most once per search request;
  a rejected name is not kept.
- AC-2: a file's text is folded once, in chunks of about 16 Ki characters
  cut at a newline; a chunk without the query is never walked, a matching
  chunk's lines are walked by offset (no line arrays), each folded line
  is its folded chunk's slice, and folding stops at the chunk where the
  limit is reached.
- AC-3: on the same queries, hits equal the 0.4.0 line-by-line matcher's.
- AC-4: the large notes in `bench/match.ts` (one multi-step letter in
  ASCII, empty lines, non-Latin at the limit) are no slower and need no
  more memory than with the 0.4.0 matcher.

## Scope

`src/view/match.ts` (new: the matchers, out of `caller-view.ts`), its
test, `bench/match.ts`, plan backlog 7. Not: the walk, reads, access
decisions, or the other items of backlog 7 (EOF read, stat-only probe,
index).

## Plan

- Folding is per code point and never crosses a newline (NFC neither
  composes nor reorders across one; every code point is stable after two
  steps, guard-tested in `fold`), so a folded line is a slice of the folded
  text. A needle holding no newline cannot span a chunk cut. The
  line-count fallback is defensive and unreachable today.
- Guards: a seeded comparison of 4,000 generated texts against the 0.4.0
  matcher (case, ẞ, sigma, combining marks beside newlines, U+FE0F, CR,
  lone surrogates; chunk sizes 0 to 12 put a cut at every position), six
  edge cases at every chunk size (empty text or needle, lone surrogates,
  hits already collected, trailing CRLF), and a fold counter on the name
  matcher. Mutations each fail a guard: weaker whole-text fold, no name
  cache, shifted line, CR kept; then a cached rejected name, a line count
  off by one at a cut, and the cut newline kept in the next chunk (loops).
- Refusals are untouched: the search loop's access, bounds and hidden
  checks did not change.

## Run log

- `bench/run.ts` needs the Linux resolver, so `bench/match.ts` times the
  matching stage alone on any platform. macOS arm64, 10,000 notes
  (13.6 MiB), median of 7, ms before → after, same hits on all four:
  `the` 149 → 135, `quokkaberry` 35 → 15, `#topic/` 58 → 49, absent
  word 42 → 21. A first version folded matching files twice and slowed
  common queries by about 10%; folding once fixed it.
- After the Codex fixes (chunks, offsets, positive-only name cache), same
  machine under load, median of 7: `the` 164 → 180 and 188 → 166 on
  reruns (noise), `quokkaberry` 43 → 18, `#topic/` 66 → 55, absent word
  48 → 25. Large notes, 0.4.0 → now, same hits: 8 MiB ASCII with one ẞ,
  limit 50, 41 → 25; 8 MiB of empty lines 476 → 84; 8 MiB Cyrillic,
  limit 1,000, 6 → 3. The empty-lines note under a 96 MiB heap: 283 MiB
  RSS with the whole-text version, 70 MiB now.

## Independent review

Interim same-family review (Fable, fresh context; does not replace the
owed Codex or other-family review): no must-fix. Exhaustive alignment
check over every code point and lone surrogate in seven contexts and
400,000 random texts: no difference from the 0.4.0 matcher. Two timing
nits, accepted: the file where the limit is reached is now folded whole
(at most once per request; an 8 MiB file with non-Latin-1 text takes
69 ms, was 5.5 ms); and the benchmark is ASCII without a limit, so it
overstates the gain on non-Latin-1 text (1.9x, not 3.6x, on a rare
query) and misses that one 8 MiB non-Latin-1 file with a 1,000-hit
limit is slower (69 ms, was 50 ms). Both are gone with the chunks.

Codex (medium) of a1f615f: no must-fix; no difference in results,
refusals or access. Three should-fix, all taken: one ẞ in a large mostly
ASCII note made it 2.5x slower than 0.4.0 (whole-text folding passes);
a matching file allocated two full line arrays (an 8 MiB note of empty
lines grew the heap by 64 MiB); the name cache kept every rejected path
until the request ended. Nit taken: the seeded generator lost its low
bits to float multiplication (453 distinct cases), now `Math.imul`, with
explicit edge cases. Noted, not in scope: wall-clock deadline refusals
shift with speed; a file the caller may search and list but not read is
opened and found by name only, as in 0.4.0.

## Outcome

Pending
