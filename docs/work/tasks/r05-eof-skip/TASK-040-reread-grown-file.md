---
status: active
release: r05-eof-skip
number: 040
size: S
prd: PRD-001.R4
---

# TASK-040 — Reread a file that grew during the read

## Spec

Plan backlog 7 asked to skip the read past a file's stat size. That read
also catches a file whose stat keeps reporting a size below what it
reads (a stale network attribute cache, FUSE), which no stat comparison
shows, so it stays. What changes is its answer: any byte past the size
was refused as too large, even a file that only grew during the read.

- AC-1: a bounded read returns the stat size's bytes and whether a byte
  follows; a size over the bound is refused before reading.
- AC-2: a file that grows during the read is read again at its new size
  and returned, or refused as too large when that size is over the bound.
- AC-3: a file that reads past a size its stat keeps reporting is
  refused ("unparseable" after the second read), never cut to that size.

## Scope

`src/resolver/fd.ts` (`readBounded`), `src/resolver/resolver.ts`
(`readChecked`), a new `fd.test.ts`, `src/resolver/resolver.test.ts`,
plan backlog 7. Not: the other item-7 work (a stat-only probe, an index).

## Plan

- `readBounded` reads up to one byte past the size and reports it;
  `readChecked` treats that byte like a changed stat: read once more,
  then refuse.
- Guards: a `readBounded` without the extra byte fails three AC-1 tests;
  AC-2 and AC-3 run on Linux only (the resolver suite, CI).

## Independent review

Grok (other family), on the first version, which dropped the extra read
for one system call less per file: must-fix, a stable size below what
the file reads would return a cut body as the file (an edit based on it
writes the cut back). Verified: reads cross mounts inside the vault and
the root's file system is checked only under WSL. Fixed by keeping the
read as above; its suggested tests (growth past the bound, a stale size)
added. Rereview of the fix owed.

## Outcome

Pending
