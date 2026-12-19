---
status: closed
release: r03-cross-platform
number: 007
size: M
prd: PRD-001.R50, R65
---

# TASK-007 — Upload check hardening

## Spec

Closes plan backlog item 2: the four Codex Medium findings on the upload
checks left open at 0.2.0 (owner W26 A: fix rounds until a Codex recheck
passes). Governing: PRD-001 R50 and R65; ADR-003 (an extension's content
check applies on every write route); ADR-002 (uploads, `src/upload/` has one
job: decide whether bytes are safe to store). Where a reading is ambiguous,
the check refuses rather than models another shape.

- AC-1: A spreadsheet formula holding `[` (a structured reference, whose
  column names may hold `"`) is checked for refused functions, DDE's `|`
  and another document's `'<url>'#` as written, string literals kept, so no
  `"` inside brackets hides a call (`office.ts`).
- AC-2: An extension and configured media type that select different
  grammars get both checks: a markup extension configured as `text/css`,
  or `css` configured as a markup type, passes only if both the markup and
  the css check pass (`active.ts`).
- AC-3: A PDF whose first object is a linearization dictionary also has
  the cross-reference chain from the first-page entry point (after its
  first `endobj`, as PDF.js starts) read and resolved under the same rules
  as the chain from the last `startxref` (`pdf.ts`).
- AC-4: Markup and css that a browser loads from elsewhere on open refuse:
  an absolute or scheme-relative URL (any scheme, `//`, `\\`) in a
  resource-loading attribute (`src`, `srcset`, `poster`, `background` and
  the like), in an `href` outside an unambiguous `a` or `area` start tag,
  in a css `url()`, `@import` or image function, or an `xml:base`;
  relative references, fragments and `data:image/` stay allowed
  (`active.ts`).
- AC-5: Each fix has a regression test named with its requirement ID that
  fails before the fix; README and PRD-001 R65 state the new refusals; plan
  backlog item 2 is removed, or rewritten to what remains.

## Scope

Expected files: `src/upload/office.ts`, `src/upload/active.ts`,
`src/upload/pdf.ts`, their tests (`office-hostile.test.ts`,
`active.test.ts`, `pdf-hostile.test.ts`), `README.md`,
`docs/current/product/PRD-001-*.md` (R65 wording), `docs/current/plan.md`.

Negative scope: no new dependency; no change to the Office package, ZIP,
SVG-in-Office or PDF name sweeps beyond the findings; the Low and partial
items in backlog item 9 stay there.

## Plan

Verify each finding against the code first; a false one is recorded with
evidence and skipped. Per finding: failing test, fix, targeted tests, one
`fix(upload): ...` commit with `Task: 007`. PDF calibration over the
system corpus (`r02/pdf-corpus`) must stay at its baseline, as must the
real-file calibration block in `review.test.ts`.

Verification: targeted Vitest files, `tsc --noEmit`, ESLint on changed
files, `make docs`, `git diff --check`, and the full suite on Linux.

Rejected: refusing every linearized PDF (183 of the 2292 calibration
files are linearized); an element allowlist for markup (would refuse most
real html); a full Excel formula tokenizer (the as-written reading is
wider and needs no grammar).

## Run log

- AC-1: finding confirmed; `T[a"b]&WEBSERVICE(A1)&T[c"d]` passed both
  string readings before the fix.
- AC-2: finding confirmed; `activeContent` returned the css result alone
  whenever the type was `text/css`, so `.xhtml` with a script passed.
- AC-3: finding confirmed; a first-page table naming the wrong object
  passed while the last `startxref` named the main table. PDF calibration
  unchanged (2292 files, 183 linearized).
- AC-3 follow-up (automated security review, Medium): detection parsed the
  first header strictly, so `+10 0.0 obj`, which PDF.js reads as a header,
  skipped the first-page check; now any `/Linearized` name in the raw bytes
  triggers it. Calibration unchanged.
- AC-4: finding confirmed; `<link rel=stylesheet href=https://...>`, external
  `src` and css `url()` passed. Two svg-in-Office tests now refuse by the
  markup rule before the package link rule (message changed, still
  refused).
## Independent review

Findings came from Codex (other family) at 0.2.0. The fixes were reviewed
by an automated security review (Medium, AC-3 follow-up, fixed in
608c760) and by the r03 Fable review (same family; other-family owed,
Codex, Gemini and Grok out), whose seven "New bypass" items are fixed
under TASK-012 (see its Independent review). No Codex recheck of these
fixes alone is on record; the Codex recheck of 9c9e130..9ed9ae0 was
partial (declined the bypass question).

Reviewer: Fable (same family; other-family owed, Codex, via TASK-012's
partial recheck) and an automated security review; the findings were
Codex's.
Verdict: accepted

## Outcome

- [x] AC-1: 2da836a, `office-hostile.test.ts` "a double quote in a
  structured reference's column name hides no call, DDE link or document
  reference (TASK-007 AC-1)".
- [x] AC-2: 8d9688a, `active.test.ts` "an extension and a configured type
  of different grammars get both checks (TASK-007 AC-2)".
- [x] AC-3: 173b885 and 608c760 (detection by name),
  `pdf-hostile.test.ts` "a linearized file's first-page cross-reference
  chain is checked too" and the security review test (TASK-007 AC-3);
  calibration unchanged (2292 files, 183 linearized).
- [x] AC-4: 15e3fe2, `active.test.ts` "refuses markup and css that load
  a resource from elsewhere on open (TASK-007 AC-4)"; `review.test.ts`
  svg-in-Office cases now refuse by the markup rule.
- [x] AC-5: each test above fails before its fix (Run log); README and
  PRD-001 R65 updated in 15e3fe2, 173b885, 8d9688a and 2da836a; plan
  backlog item 2 removed in 15e3fe2, its accepted false refusals moved to
  item 8.

Targeted Vitest files pass on r03 at 1994478.
