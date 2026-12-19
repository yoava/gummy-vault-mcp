---
status: closed
release: r04-socket
number: 018
size: S
prd: PRD-001.R50, R65
---

# TASK-018 — Read a PDF startxref offset as readers do

## Spec

Codex finding on TASK-007 (plan backlog item 13): `checkXref`
(`src/upload/pdf.ts`) read the number after the last `startxref` with
`parseObject`, which skips a PDF comment. PDF.js (`Document.startXRef`,
`src/core/document.js`) skips space, tab, CR and LF, collects bytes 0x20 to
0x39 and `parseInt`s them, so for `startxref %c` and then the offset it reads
no offset and rebuilds the table by scanning. The check followed the offset
and never asked `rebuildable()`, so a file whose rebuilt view differs from
the judged chain passed.

- AC-1: a comment between `startxref` and its number is refused with
  `NO_XREF` unless the body is rebuildable (`rebuildable()`).
- AC-2: a plain `startxref` offset is judged as before.
- AC-3: the space forms PDF.js reads (CRLF, spaces, tabs, blank lines;
  trailing bytes past the digits) pass as before; a sign or no number is no
  offset, refused unless rebuildable.

## Scope

Expected: `src/upload/pdf.ts`, `src/upload/pdf-hostile.test.ts`,
`docs/current/plan.md` (remove the item's line), `CHANGELOG.md`.

Negative scope: the other findings of plan item 13; the first-page and
`/Prev` chain rules; a file with no `startxref` (still `NO_XREF`). No new
dependency, configuration key or public contract.

## Plan

`startxrefOffset` mirrors PDF.js's read and returns -1 for no number, which
`checkXref` already treats as an unreadable entry (passes only if
`rebuildable()`, else `NO_XREF`). The linearized entries share that loop, so
they stay consistent. Tests first; the AC-1 and AC-3 tests fail with
`parseObject` restored. Verification: tsc, eslint, `make docs`,
`git diff --check`, the touched tests, then the full suite under a scratch
HOME; CI is the Linux gate. Review tier 1 (input parsing): one adversarial
round.

## Run log

- PDF.js source read from `mozilla/pdf.js` master, `Document.startXRef`.
- Mutation: `parseObject` restored in place of `startxrefOffset`; the AC-1
  and AC-3 tests fail.

## Independent review

Reviewer: Claude Fable 5.2 (tier 1, adversarial; other-family review owed while Codex is capped).
Verdict: accepted

- The r03 exploit (a comment before the offset, with a `javascript:` URI hidden in object streams) is now refused. The control file with a plain offset passes.
- `startxrefOffset` matched PDF.js `Document.startXRef` on 2,000,000 random gap-byte sequences, with no disagreement. Restoring `parseObject` fails AC-1 and AC-3. The 201 upload tests pass. The check stays linear.
- One informational Low: poppler and mupdf skip FF and NUL in the gap where PDF.js does not. Such a file reads as rebuild here, so it passes only when `rebuildable()`, which excludes the object streams that could hide content. No change.

## Outcome

- [x] AC-1: a comment between `startxref` and its number is refused unless the body is rebuildable.
- [x] AC-2: a plain `startxref` offset is judged as before.
- [x] AC-3: the space forms PDF.js reads still pass.
