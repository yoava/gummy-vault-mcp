---
status: active
release: r05-packaging
number: 029
size: S
---

# TASK-029 — Ship only what runs in the npm package

## Spec

D-03 requires a `files` allowlist and an installed-tarball smoke test
before any publish; ADR-005 (proposed) decides their form. No publish.

- AC-1: `package.json` has the `files` allowlist from ADR-005 and a
  `build` that deletes `dist/` first; `private` stays.
- AC-2: `src/packaging.test.ts` packs and extracts the real tarball and
  fails when the pack gains or loses a top-level entry, ships a map,
  test or helper, when the packed `--version` differs from the package,
  or when packed code imports a file not packed or a package outside
  `dependencies`.

## Scope

Files: `package.json`, `src/packaging.test.ts`,
`docs/work/adr/ADR-005-packaging.md`, `docs/current/plan.md` (backlog
item 10), this record. Not in scope: publishing, removing `private`,
provenance, the container image, Makefile or CI changes.

## Plan

Measure the current pack, then the allowlisted one (ADR-005 F1-F5).
Stage, pack and extract in a temporary folder so the test never writes
to the checkout; read imports with TypeScript's `preProcessFile`
(already a devDependency) instead of a regex. No tar library is locked
and the gate PATH may lack `tar`, so the test reads npm's ustar output
with `zlib` and a short reader. Mutation-check each assertion.

## Run log

- A regex import scan misread a string literal as an import; replaced
  by `preProcessFile`.

## Independent review

Reviewer: Fable (Claude-only; another family owed when quota allows)
Verdict: accepted

Round 1, changes requested: 2 High, 3 Medium, 5 Low, 3 Nit.
All High and Medium fixed and mutation-checked:

- H1 `prepack` never runs (`.npmrc` `ignore-scripts=true`): dropped;
  `build` cleans `dist/`, the ADR records F6 and that publishing must
  build explicitly.
- H2 the test ran the staged build, so a runtime import of an excluded
  helper passed: the test now extracts the real tarball, runs it, and
  resolves relative imports against packed files.
- M1 stale `dist/` with compiled tests shipped: `!dist/**/*.test.js`;
  the stage builds with tests emitted so the guard is exercised.
- M2 strongest option missing, D-03 reading silent: the ADR now
  recommends pack-and-extract and states the D-03 reading.
- M3 computed imports escape the check: recorded in the ADR.
- Lows taken: F2 count (seven helpers), npm path with a clear error,
  `junction` links, guarded cleanup. Not taken: plan.md naming ADR-005
  (lands only once it is accepted).

Recheck: accepted; each reproduction now fails the test, the tar reader
is correct for npm's output. Lows: `npm_execpath` is trusted only when
it names `npm-cli.js` (taken); the test packs its own build, so a pack
of a stale real tree is caught only by the publish procedure (plan
backlog item 10); an omitted module is caught only through a literal
import (ADR Consequences).

## Outcome

Pending
