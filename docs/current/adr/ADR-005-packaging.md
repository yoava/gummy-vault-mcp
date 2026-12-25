# ADR-005 — npm package contents and the tarball smoke test

**Status:** accepted (2026-12-25)

## Context

D-03 (accepted 2026-12-16) names the package, binary and container
image `gummy-vault-mcp`, and requires, before any publish, a `bin` entry, a `files` allowlist and an installed-tarball smoke
test. `package.json` has `bin` (`gummy-vault-mcp` → `dist/cli.js`) and
`"private": true`; it has no `files`.

Facts, measured on `b961913` with npm 11.21.3 (bundled with Node 26.15.0):

- F1 `npm pack --dry-run` today packs 213 files, 713,811 bytes: `.agentic`,
  `.claude`, `.github`, `docs`, `scripts`, `src`, `test`, `bench`, the
  Makefile and every config. It holds no `dist/`, which is gitignored and
  built only by `npm run build`, so the published binary would not run.
- F2 `tsc -p tsconfig.build.json` emits 63 `.js` and 63 `.js.map` files;
  seven are the test helpers `testing.js`, which no runtime file imports.
  The maps point at `src/`, which a package without sources lacks. `tsc`
  never deletes old output, so a `dist/` once built with
  `tsconfig.json` keeps compiled tests.
- F3 With the `files` list in the Decision, the pack holds 63 entries,
  192,912 bytes (661,434 unpacked): `dist`, `examples`, `README.md`,
  `LICENSE`, `CHANGELOG.md`, `SECURITY.md`, `package.json`, with no map,
  helper or test, also from a `dist/` holding compiled tests. npm adds
  README, LICENSE and package.json itself.
- F4 `npm install --offline --omit=dev --ignore-scripts <tarball>` into an
  empty prefix, with the developer's npm cache, installs 98 packages in
  under a second, and the installed `gummy-vault-mcp --version` prints
  `0.4.0`.
- F5 Under a temporary HOME, as `make test` runs Vitest, `npm config get
  cache` names an empty folder under that HOME, so F4's offline install
  cannot run inside the test suite without reaching the network.
- F6 The committed `.npmrc` sets `ignore-scripts=true`, which also skips
  `prepack` and `prepublishOnly`: with no `dist/`, `npm pack` exits 0 and
  packs 7 files. A lifecycle script cannot guarantee a build.

## Options considered

Each option pairs what the package holds with how that is tested. Every
`files` option uses the same allowlist (fails closed: a new governance,
test or secret-bearing file never ships unless added; a new runtime asset
must be added by hand).

### Option A: `files` allowlist, pack and extract the real tarball inside Vitest (recommended)

- A test builds `src/` into a temporary project, runs `npm pack`, and
  extracts the tarball into an install folder; only `node_modules` is
  linked in. The packed `dist/cli.js --version` runs from what was
  packed, and every literal import in the packed code must resolve to a
  packed file, a `dependencies` entry or a `node:` builtin (read with
  TypeScript's `preProcessFile`). It also asserts the top-level entries
  exactly and that no map, test or helper ships.
- Local and deterministic, no network or npm cache, no protected-file
  edit, no write to the checkout; about 2.5 seconds measured.
- The tarball is not installed by npm, so dependency resolution from the
  packed `package.json` is not exercised; the import check stands in for
  it. A computed `import(name)` escapes the import check; none exists in
  `src/` today.

### Option B: `files` allowlist, list the dry-run entries and run the staged build

- Cheaper by one pack and one extraction.
- Runs code from the build, not the pack: a runtime import of an
  excluded file (a helper) passes the test and fails for users.

### Option C: `files` allowlist, `npm install` of the tarball offline

- Closest to a user's install (F4): resolves `dependencies` from the
  packed `package.json`.
- Needs the populated npm cache, which the suite's temporary HOME hides
  (F5); it fits a CI step or a Makefile target, both protected files, so
  the owner applies a patch, and it differs between a fresh checkout and
  a warm cache.

### Option D: `.npmignore` denylist

- Shorter for a repo that ships most of its tree.
- Fails open: every new top-level file ships until someone lists it,
  which is how F1's tree would leak `.claude/` and `docs/`.

### Option E: keep packing the tree

- No work. Ships no runnable code (F1); rejected.

## Decision

Option A.

- Over B: B's test passes on a package that fails at start; A runs the
  packed code.
- Over C: C cannot run in the gated suite (F5) without a protected-file
  patch and a warm cache; A runs on every `make test`. C can be a
  release-checklist step later.
- Over D: an allowlist cannot leak a file nobody listed (F1).
- Over E: E ships no runnable code (F1).

D-03 asks for an installed-tarball smoke test; A extracts the real
tarball and runs it, with the import check in place of npm's dependency
install. Accepting this ADR accepts that reading of D-03.

`package.json` gets `files: ["dist/", "!dist/**/*.map",
"!dist/**/*.test.js", "!dist/**/testing.js", "examples/",
"CHANGELOG.md", "SECURITY.md"]`, and `build` deletes `dist/` before
compiling, so a build never leaves stale output. Because of F6 no
lifecycle script builds before a pack: the publish procedure (out of
scope here) must run `npm run build`, then this test, then pack. A
future runtime module named `testing.js` would be excluded; the import
check would catch its use. `"private": true` stays; removing it is a
release decision. Out of scope: publishing, provenance, the container
image.

Validation: `src/packaging.test.ts` (test names carry `ADR-005`). Each
failure mode was checked by mutation, and each fails it: dropping the
map or test exclusion, dropping `examples/`, dropping `files`, a runtime
import of a devDependency, and a runtime import of a test helper.

## Consequences

- Every future runtime asset needs a `files` entry; the import check and
  the binary run make an omitted module visible, not an omitted data file
  read only after start.
- `make test` gains one build and one pack, under three seconds.
- The publish procedure must build explicitly (F6).
- Reversible: `files` and the test can change in any later commit; only a
  publish locks in what a version shipped.
- Still open: provenance, the container image, the publish workflow, and
  when `private` goes (a release decision).
