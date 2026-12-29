# ADR-003 — Access rules: allow, limit and deny over selectors

**Status:** accepted (2026-12-17)

Tier: Full (security boundary, public configuration contract).
Review: 2027-03-01.

## Context

0.1 authorizes by per-identity grants: actions plus gitignore paths, with
`!` exclusions that win across that identity's grants per action
(ADR-002). The P2 deny policy (PRD-001 R5, R6, R7, R46, R56, R12) is six
specific features that 0.1 does not implement; an unlocked git-crypt note
is served today to a `**` grant (`src/policy/vault.ts`, class comment).

Operators need one mechanism: for files picked by a selector (path, name,
frontmatter property, tag, git-crypt coverage, extension), state which
principals or roles may do which actions. Example: the owner may do
everything; files named or marked sensitive are list, search and read
only; `/archive/` is invisible; git-crypt files are list only. CHG-002
rewrites the P2 requirements as configurations of it.

Constraints: decisions in-process; default deny; fail closed (R9); denied
looks missing (R10); filter before use (R11); content selectors can be
changed by any caller who can edit.

## Decision drivers

Gates (an option failing one is never ranked first):

- G1 Decisions in-process, no network; a local `git check-attr` may
  collect facts.
- G2 Facts are true, false or unknown; unknown matches every limit and no
  allow; an erroring rule denies; an invalid config refuses start and
  reload.
- G3 Permissive license; the constitution's dependency screen, transitives
  included.
- G4 Node 26, TypeScript, Linux.
- G5 The owner example and the R5, R6, R7, R46, R56 cases are
  configuration, proven by one shared acceptance suite.
- G6 No ordering and no added allow overrides a restriction; an exception
  lives on the restriction.
- G7 Writes are checked on the state before and after: no write sheds a
  restriction, and no move gives its caller an action on a file it lacked,
  create aside.
- G8 Strict schema: an unknown key, action, principal, role or selector
  refuses to load.
- G9 Every decision yields the ids of the deciding rules.
- G10 One action table (below).

Criteria (weight; 1 / 5):

| Criterion | W | 1 | 5 |
| --- | --- | --- | --- |
| Misconfiguration safety | 30 | a typo, omitted line, role change or placement widens silently | every seeded widening refused at load or shown by `diff`; mistakes only narrow |
| Content and evaluation safety | 10 | an edit or bad frontmatter flips toward allow | facts only narrow |
| Operator clarity | 25 | a reader mispredicts most fixture decisions | each rule reads alone; reader predicts every decision and the deciding rule |
| Expressiveness beyond gates | 10 | an exception or new role needs code or duplicated rules | one config change each |
| Build and upkeep (engine, config surface) | 15 | large engine or dependency plus adapters | small engine, existing dependencies |
| Performance (gate: warm p95 < 1 s, 10k notes) | 5 | just clears the gate | rules add < 10% |
| Migration from 0.1 | 5 | manual rewrite | mechanical converter with equivalence test |

Selectors, the fact cache, the before/after check and the CLIs are common
to every option and were not scored.

## Options considered

- **K0. Keep 0.1** unchanged. Fails G5.
- **K. Extend 0.1:** per-identity grants with `where:` selectors, plus a
  global deny-only layer.
- **C. Allow and deny:** unordered rules; deny overrides allow; default
  deny; a deny may carry `except:` principals or roles.
- **C2. Allow and limit (recommended, with changes):** unordered; allows
  union; every matching limit intersects, mapping principals or roles to
  the actions they keep; anyone unnamed keeps nothing. Accepted with a
  `deny` rule added.
- **C2m. C2 as a matrix:** selectors assign labels; a role × label table
  gives kept actions.
- **D2. C2 compiled to Cedar** (`@cedar-policy/cedar-wasm` 4.16.0,
  Apache-2.0, no dependencies, 13.5 MB), denying on any diagnostic. The
  mature-library option for policy evaluation.
- **E. Casbin** 5.51.1 (Apache-2.0, 5 dependencies) with a generated
  `allow-and-deny` model.
- Dropped: first-match rules and most-specific-wins (fail G6); OPA
  (sidecar fails G1; its Wasm path needs `opa build` per policy change);
  operator-written Cedar (`==` across types is false, not unknown: fails
  G2).

## Scores

Medians of two blind scorers, Codex (GPT family) and Fable (Claude
family), after refutation. Totals out of 100, from `rank.py`.

| Option | Misconfig | Content | Clarity | Express | Build | Perf | Migr | Total | Gates |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| C2 | 4 (4,4) | 5 (5,5) | 4.5 (5,4) | 4 (4,4) | 5 (5,5) | 3.5 (3,4) | 3 (3,3) | 86.0 | pass |
| C2m | 4 (4,4) | 5 (5,5) | 3.5 (3,4) | 3.5 (3,4) | 4 (4,4) | 3.5 (3,4) | 2.5 (2,3) | 76.5 | pass |
| C | 3 (3,3) | 3 (3,3) | 3.5 (4,3) | 3.5 (4,3) | 5 (5,5) | 3.5 (3,4) | 4 (4,4) | 71.0 | pass |
| D2 | 3.5 (4,3) | 4.5 (5,4) | 4 (refuted) | 3.5 (4,3) | 2 (2,2) | 2 (2,2) | 3 (3,3) | 68.0 | G3 unproven |
| K | 2 (2,2) | 2.5 (3,2) | 2 (2,2) | 2 (2,2) | 3.5 (4,3) | 3.5 (3,4) | 4.5 (4,5) | 49.5 | pass |
| E | 2.5 (3,2) | 3 (3,3) | 2 (2,2) | 2.5 (3,2) | 1.5 (2,1) | 2.5 (2,3) | 2 (2,2) | 45.0 | G3 unproven; G8, G9 only if generated |

G5 holds for no option until the acceptance suite exists; it separates
none. Votes: GPT family C2; Claude family (Fable, this author counted
with it) C2. Missing: none.

## Decision

C2 with one change (owner, 2026-12-17): a `deny` rule beside `limit`. A
deny removes actions from the principals and roles it names and leaves
everyone else alone; it has no `except:`, so a broad restriction with
exceptions is still written as a limit. C2, because it wins on
misconfiguration safety, content safety and clarity, the three heaviest
criteria:

- Over C: a C deny lists who is exempt, so a new role or a new action
  escapes every deny that omitted it; a C2 limit lists who keeps what, so
  an omission narrows (both reviewers' fixtures; board criterion 1).
- Over C2m: same semantics; a one-off exception needs a new label and
  column, and predicting a file with several labels needs a table join.
- Over D2: Cedar adds a compiler, ID mapping and 13.5 MB for an evaluator
  C2 needs about a hundred lines for; the policy analysis that would
  justify it is not exported by cedar-wasm 4.16.0 (its `cedar_wasm.d.ts`
  exports authorization, validation, parsing, formatting and schema
  functions only). An erroring Cedar policy is skipped, so fail closed
  needs a wrapper (Cedar authorization docs).
- Over E: Casbin's `deny-override` effect allows on no match
  (node-casbin 5.51.1 `coreEnforcer.ts` 488-523); `enforceEx` reports one
  rule where G9 needs all; its globs are not gitignore semantics.
- Over K: exclusions are per identity, so a second identity's grant
  without the `!archive/` line serves `archive/`
  (`src/view/grants.ts` `#own`); a global deny cannot say "the owner
  reads sensitive notes, an assistant does not".

Fallback: C, if operators find intersection of limits unworkable.

### Configuration

```yaml
principals:
  owner-login: { issuer: https://team.example.com, email: alice@example.com }
roles:
  owner: [owner-login]
selectors:                     # optional: named, for reuse
  sensitive:
    any:
      - { name: ["*sensitive*"] }
      - { property: { sensitive: true } }
rules:
  - { id: owner-all,      files: { path: ["**"] },         allow: { owner: ["*"] } }
  - { id: sensitive-ro,   files: sensitive,                limit: { owner: [list, search, read] } }
  - { id: archive-hidden, files: { path: ["/archive/"] },  limit: {} }
  - { id: crypt-names,    files: { gitCrypt: true },       limit: { owner: [list] } }
  - { id: no-agent-moves, files: { path: ["**"] },         deny:  { agents: [move, delete] } }
```

### Semantics

- A caller may do action A on file F only if some `allow` whose selector
  matches F grants A to the caller (directly or through a role), and every
  `limit` whose selector matches F keeps A for the caller, and no `deny`
  whose selector matches F names A for the caller. Rule order has no
  meaning: allows add up, and any one matching limit or deny vetoes.
- Within one limit, a caller named by several entries (directly and
  through roles) keeps the intersection of those entries; a caller named
  by none keeps nothing. Whether a limit names the caller at all is
  decided as an allow names it (subject, or exact email); once it does,
  every entry naming the caller by case-folded email narrows too, so a
  folded email can only narrow. A deny names the caller by subject or
  case-folded email. Load warns when one caller matches several
  entries. Union would let an added role entry silently restore an action
  (Codex refutation).
- Algorithm for caller P, action A, file F: (1) a built-in restriction
  refuses, looking missing; (2) compute F's facts, each true, false or
  unknown; (3) unless an allow matching F (unknown: no match) grants A to
  P directly or through a role, deny; (4) for every limit and deny
  matching F (unknown: match), a limit keeps for P the intersection of
  the entries naming P, nothing if none names P exactly, and a deny
  removes what it lists for P; if any removes A, deny; (5) allow. The
  result names the deciding rule ids.
- Built-in restrictions, not configurable: dot segments (R55), types
  outside the allowlist, the trash, and ciphertext on disk (read, content
  search, edit). A segment is a dot segment when it or its skeleton
  (below) starts with `.`.
- Selectors: `path` (gitignore globs), `name` (final segment), `property`
  (frontmatter key and value), `tag` (frontmatter `tags` and inline
  `#tag`), `gitCrypt`, `extension`; combined with `all`, `any`, `not`.
  A `tag` item `x` matches the tag `x` and every nested tag `x/...`.
  A rule's `files` is a selector written inline or the name of one under
  `selectors`; a name may appear inside `all`, `any` and `not`. Names are
  for reuse; `diff` and `explain` identify rules by `id` either way.
  Paths compare after NFC without U+FE0F. A limit or deny matches when
  the exact path, its case-folded form or its skeleton matches; an allow
  must match the exact and the case-folded form (0.1 rule,
  `src/view/grants.ts` 107-113). Folding is upper then lower case and
  final sigma to sigma, repeated until stable, so `ẞ`, `ß` and `ss` fold
  alike. The skeleton folds, drops every Unicode
  Default_Ignorable_Code_Point and folds again, until stable: it is how a
  Linux casefold folder (ext4 or f2fs `+F`) compares names, so a spelling
  that opens the same file there matches a restriction, with two
  exceptions. NFC can compose across a glob's literal and wildcard once an
  ignorable drops or a letter folds, so `name: e*` misses `éx.md` asked
  for a file named `e\u200B\u0301x.md`; and `not` is decided on the
  spelling asked, so `not: { path: [/shared/] }` lets `shared/x.md` reach
  a folder named `Shared`. Only refusing a casefold vault at start, or
  checking the on-disk name, closes them (plan backlog item 1). The dot
  rule and the refused-segment rules judge the
  skeleton too; a segment whose skeleton is empty, `.` or `..` is
  refused. A limit or deny may not use `?` in a `path` or `name` glob,
  through named selectors too: the matcher reads `?` as one UTF-16 code
  unit, so it would miss an emoji, and folding or dropping ignorables
  changes a name's length. `*` matches more and so restricts more. An
  allow may use `?`, where missing a name only grants less.
  A path glob may hold at most three `**` segments: the matcher
  backtracks over each, on a path the caller chose and with no time limit
  able to interrupt it.
- Facts are three-valued. Unparseable frontmatter, duplicate keys, a
  YAML merge key (`<<`), an alias or non-scalar mapping key at any depth,
  frontmatter over 8 KiB of UTF-8 or a note over
  the size bound make property and tag facts unknown; notes without
  frontmatter and non-Markdown files have known-empty properties.
  Values compare typed (`true` is not `"true"`); a mismatch is unknown, and
  so is a property name, value or tag that only looks the same as the
  rule's: `looseFold` drops what shows nothing, applies NFKC, makes spaces
  and hyphens plain and folds case. Other characters that look alike stay apart.
  A line end only some YAML readers know (a carriage return alone, VT, FF,
  NEL, LS, PS) in the frontmatter makes property and tag facts unknown; a
  tag of over 4,096 characters or 16 possible ends, not all plain ASCII, and
  over 100,000 such forms in a note make its tags unknown.
  Unknown matches a limit, never an allow; `not unknown` is unknown.
- `allow` selectors may use only `path`, `name` and `extension`, without
  `not`; content selectors and negation are a load error there. An edit
  can then never gain an allow.
- `gitCrypt` is true when a `filter=git-crypt*` attribute covers the path
  (one batched `git check-attr -z --stdin filter`, system and global git
  config disabled) or the content starts with the git-crypt header. If a
  rule uses `gitCrypt` and the probe fails, the server refuses to start.
- Whatever the rules, no create, edit or move puts content at a path
  that attribute covers unless the repository's own configuration gives
  the covering filter's `required` setting (`filter.git-crypt.required`,
  or `filter.git-crypt-<key>.required`) as a git boolean true, read with
  `git config --type=bool --get`, system and global config disabled, on
  every such write and never cached, as an included or per-worktree
  configuration file can change it. Otherwise a failed
  git-crypt filter would let a later commit store the content in clear
  text. Unset, false, a git error or unknown coverage refuses the write,
  after every other check of the write, with a message naming the
  setting. Coverage for a write is probed at the write, not taken from
  the cache, and counts only the repository's own attributes
  (`.gitattributes`, `info/attributes`, a repository-local
  `core.attributesFile`), not a user or global attributes file. The
  setting is read as it stands then, conditional includes included. A
  path inside a repository or submodule nested under the root has
  unknown coverage, so the write is refused. A vault with no `.git`
  entry from its root up counts as in no repository, a work tree whose
  git dir is reached only through `--git-dir` or `core.worktree`
  included. Paths the attribute does not cover are unaffected.
- Whatever the rules, no move or delete takes a file that attribute
  covers to a path it does not cover, where a later commit would store
  it in clear text: each file a move takes, and each file a delete
  takes to its `.trash/<UTC time>-<random>/<path>`, is judged at both
  ends by the same probe at the write. The writer names the trash path
  before the approval, so the path judged is the path renamed to. A
  delete is also allowed when git ignores that trash path
  (`git check-ignore`, system and global config disabled, asked at the
  delete); an ignored destination does not allow a move. A covered
  trash path needs its filter's `required` setting, as any path content
  lands at does, ignored or not. A file covered at its source is also
  refused a destination that a different git-crypt filter covers
  (another key), ignored or not: a later commit would encrypt it for
  other readers.
  Unknown coverage at either end refuses. The refusal comes after every
  other check and names the ways out: uncover the note in
  `.gitattributes`, do it outside the server, or, for a delete, cover or
  ignore `.trash/`.

Actions (G10): `list` shows a name; `search` is the right to call search,
where a name hit also needs `list` and a content hit or snippet also needs
`read`; `create`, `edit`, `move` and `delete` also need `list` on every
touched path, and `edit` also needs `read`, as does a move that changes a
file's extension on that file, since its content is checked against the
new type and the answer tells of it. A child without `list` is
absent from listings, counts and cursors; a folder shows only with a
visible descendant (R13).

Writes (G7): create is checked on the destination and the new content;
edit on the bytes before and the bytes to be written; move on both ends
of every descendant; delete on the source. A write is refused if any limit
matching the file before does not match it after, so no write can shed a
classification; reclassifying is done outside MCP. A move is refused if
the caller could do any action other than create on a moved file at the
target that it cannot do at the source; create never overwrites, so it
grants nothing on an existing file. A move may still widen another
principal's access through an allow at the target, since sensitivity
lives on restrictions (G6). 0.1's one-grant-covers-all-paths rule
becomes: the caller must be allowed the action on every touched path.

Cache: facts live in memory only, per path, validated on every use by
device, inode, size, mtime and ctime in nanoseconds; they survive a
reload, decisions do not (R11). Coverage facts are recomputed when any
`.gitattributes` under the root or `$GIT_DIR/info/attributes` changes; a
"no repository" answer is rechecked on every probe against `.git` in the
root and above it and the `.gitattributes` files it read.

Change safety: `gummy-vault-mcp diff OLD NEW` lists structural widenings:
a removed or narrowed limit or deny, an entry or action added to a
limit, a principal, role or action removed from a deny, a member added to
a role a limit names or removed from a role a deny names, a changed
selector a limit or deny uses, a new or wider allow. `diff` and the ack
also cover `writes` turned on, a type added to `types` or served as
another media type, a type made uploadable, a raised `bounds.fileBytes`,
`bounds.responseBytes`, `bounds.requestBytes` or upload bound, an origin
added to `http.origins`, and any change of `root`,
`cloudflare.teamDomain` or `cloudflare.audience`; when `stateDir` holds no
accepted state the baseline is an empty configuration, and a bound the
accepted state lacks reads as zero. With neither `stateDir` nor
`--prev-config` there is no baseline, so a start is refused. A reload whose config widens loads only if its `ack:`
equals the hash `diff` prints. `explain --as P --action A --path F [--to G]`
prints the decision, the deciding rule ids and each fact's value; `audit
--as P` counts files per action and per limit. All are local CLIs, never
MCP tools. Every denial in the audit log carries the deciding rule ids.

Migration: 0.1 grants convert mechanically (`migrate-config`): each grant
becomes an allow; each per-identity `!` exclusion becomes a limit that
keeps every other principal's actions. 0.2 still loads the 0.1 format by
converting it at load, with a warning; a test proves equal decisions on
the 0.1 suite, except that names differing only by U+FE0F or Unicode
normalization are one name (R62), as the warning says.

Components, one job each: `src/policy/facts` (compute and cache a file's
facts), `src/policy/rules` (load, validate and evaluate rules),
`src/policy/explain` (diff, explain, audit). No new dependency: `ignore`
and `yaml` are already screened.

## Refutation

| Objection | Source checked | Change |
| --- | --- | --- |
| D2's rule ids reach the operator | `cedar_wasm.d.ts` 4.16.0 `reason: PolicyId[]` | D2 clarity 4, not 3 |
| One caller matching several entries of one limit is undefined; union reopens | board v2 | intersection within a limit |
| A limit on `/archive/` misses `Archive/` | `src/view/grants.ts` 107-113 | limits match exact or folded |
| A reload that drops a limit, previewed on an empty folder, opens it | Codex premortem | structural `diff` plus reload `ack` |
| C wins where many roles share few restrictions | Codex and Fable | accepted; this deployment has one owner and four classes; fallback C |
| G5 fails everywhere until the suite exists | board v2 | acceptance condition, not a separator |

## Sensitivity

C2 leads by 9.5 over C2m and stays first under every one-weight change.
With ±1 noise on every score (20,000 runs) C2 is first in 74%, C2m 21%,
C 5%: sensitivity to assumed noise, not a probability.

## Risks

Impact × probability, inherent → residual (after this ADR's mitigations).

| Risk (C2) | Inherent | Mitigation | Residual |
| --- | --- | --- | --- |
| A config edit removes or weakens a limit and opens files | 5×3=15 | structural `diff`, reload `ack`, seeded-widening tests | 5×1=5 |
| A role gains a member who then passes every limit naming it | 4×3=12 | `diff` lists each limit the member now passes | 4×1=4 |
| An editor strips `sensitive: true` or renames a file to escape | 4×3=12 | before/after check; content selectors only in limits | 4×1=4 |
| An unevaluable fact (bad YAML, git missing) grants | 5×2=10 | three-valued facts; refuse start on probe failure | 5×1=5 |
| `Archive/` escapes a `/archive/` limit | 4×3=12 | folded matching for limits | 4×1=4 |
| Intersection blocks a workflow; the operator deletes a whole limit | 3×3=9 | `explain` names each limit removing the action | 3×2=6 |
| Property selectors push list or search past 1 s | 2×3=6 | stat-validated fact cache | 2×2=4 |

C2m, the strongest rival, carries the same semantic risks plus a matrix
that grows by one column per one-off exception (3×3=9 inherent, 3×2=6
residual).

Overall C2: highest score 15 inherent, 6 residual. Chance of any impact-4+
event in a year: about 60% inherent, about 10% residual (inferred).
Value lost by avoiding it (K0): the owner's sensitive, archive and
git-crypt cases stay inexpressible, and git-crypt notes stay served.

## Consequences

- Easier: every P2 deny case is a rule; new selector kinds add facts, not
  semantics; `explain` answers "why".
- Harder: writes are refused when they would drop a classification;
  operators must name every role a limit keeps.
- Locked in: the `allow` / `limit` / `deny` vocabulary, selector kinds, and action
  names become public configuration contract; roles, which ADR-002
  leaves to this ADR, are defined here.
- Harder: with writes on, a vault under git-crypt must set its filter's
  `required` in the repository, cover or ignore `.trash/` before a
  covered note can be deleted, and a vault inside a repository needs a
  working `git`.
- Open: the benchmark on the 10k-note fixture; a `reclassify` action.

Prediction: by the review date, the owner's config has at most six rules,
no widening reaches production without an `ack`, and warm list and search
on 10k notes stay under 1 s. Confidence 75%.

Confirmation: the shared acceptance suite (owner fixture; R5, R6, R7, R46,
R56 cases; one seeded-widening case per `diff` line) passes, and the
review compares the prediction.
