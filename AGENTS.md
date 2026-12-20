# Gummy Vault MCP agent guide

Canonical contributor guide; add only what a senior contributor cannot infer.

## 1. Project overview

A secure MCP server (stdio and HTTP, TypeScript) that lets AI agents read and
use a folder of Markdown notes. Before adding a name, path, example or fixture,
apply the constitution's public-repository rules. Product requirements,
decisions, and phase gates live in committed artifacts; chat or session state
never constitutes approval.

## 2. Layout

- `src/`: product source, with colocated `*.test.ts` tests.
- `docs/current/`: what governs now: `constitution.md`, `product/` PRDs,
  `adr/` decisions in force, `design/`, `plan.md`, `open-decisions.md`.
- `docs/work/`: in progress, not binding: drafts under the same folder names,
  `changes/` requirement deltas, active `tasks/` and `research/`.
- `docs/records/`: closed tasks, verification evidence, incorporated changes,
  finished research, and `log.md` for events Git cannot show.
- `.agentic/`: document templates and the scaffold version.
- `scripts/`: deterministic governance checks and their tests.

Load this guide, the constitution, your task, and what it cites; search
`docs/current/` first. Only `docs/current/` governs; never treat a draft,
research note, or record as a requirement or decision. For why or when
something changed, use `git log --follow -p <file>` and `docs/records/`.

Current documents state the present answer completely: rewrite them in
place, never add amendment, history, or log sections; the why goes in the
commit body. `make approve DOC=<path>` moves an approved draft into
`docs/current/` (a human approval commit); `make close DOC=<path>` moves
finished work into `docs/records/`.

## 3. Adding behavior

1. Classify the change as S, M, or L and create only proportionate artifacts.
2. Cite accepted requirements and governing ADRs.
3. Record one focused task with expected files, negative scope, and verification.
4. For a new component, land the observable walking skeleton first.
5. Add acceptance evidence before implementation where the risk warrants it.
6. Run `make verify`, read the complete diff, and obtain independent review.
7. Land code, tests, current docs, and the closed task record together.

Never add a framework, external service, storage format, public contract, or
load-bearing structural decision without an accepted ADR; any other
dependency follows the constitution's dependency policy instead.
Get a second opinion from another model family before a hard-to-reverse
decision, on a risky or security-sensitive diff, and after two failed
debugging hypotheses; the owner may change these triggers.

## 4. Design rules

Every design and every code change follows these:

1. **One component, one job.** A component does one thing well. If its job
   needs "and" to describe, split it into several components.
2. **No duplicated code.** When logic appears a second time, extract it to a
   shared function, module, package, or library, scoped to its callers.
3. **Mature library before new code.** Before writing a capability, search
   for a popular, stable library that already does it well. Use it once it
   passes the constitution's dependency screen (mature, security-reviewed,
   risk-analyzed, permissively licensed); write custom code only when the
   search shows none fits.

- Token discipline: one agent per phase, handing over through a file; read
  line ranges, not whole files; print only the tail of test output.
- A design review maps each stated goal to the acceptance test proving it.
- A new rule names its guard test, or says why it has none.
- `make verify` runs from a fresh worktree with no prior setup.
- A scan gate fails on empty input: in a worktree, scan files or the range
  patch on stdin, never a mode that can scan nothing.

## 5. ADR process

Follow `docs/current/adr/ADR-000-adr-process.md`: draft in `docs/work/adr/`,
rewrite accepted ADRs in place, and retire a number rather than reuse it. Keep
`docs/current/adr/README.md` current. Every ADR compares at least two options
honestly, marks the recommended one and backs the choice with checkable
evidence, and is accepted before implementation.

## 6. Task workflow

Use `.agentic/templates/task.md`; active tasks live in
`docs/work/tasks/<rNN-slug>/TASK-NNN-slug.md`. Task numbers are monotonic
repository-wide. Every numbered file starts with its ID: `ADR-`, `PRD-`,
`DES-`, `TASK-`, `CHG-`. A task with a tracker issue links it in frontmatter
`issue:`, and its commits cite it in a `Refs:` trailer. Planning slices a task
too large for one review (L, several components, or over about 500 changed
lines) into sub-tasks of its issue when the slices share one goal and ship
together, else into independent tasks. A slice is one reviewable unit (branch
or commit series, gates, review) landed on its own, its commits trailed `Task:
NNN` and `Refs:` the sub-task key; the task lists its slices (key, scope,
status) and closes with the last. An implementer that finds its task too big
stops and reports a slicing proposal. Release work uses an `<rNN-slug>` branch
and a pull request into protected `main`. A code-landing task is one commit
containing implementation, tests, documentation, and bookkeeping, with a `Task:
NNN` trailer. Unattended runs follow `docs/current/runbooks/orchestration.md`.
The owner decides each phase approval, tag and merge. An agent runs one on his
yes for that item, or alone when the decision process ran and all its reviewers
agree, it is cheap to undo within a week, and the task records it. After each
step, triage the backlog and start its top item unprompted until the owner says
stop; pause only for his decisions.

Commit messages follow Conventional Commits and drive SemVer:

- `type(scope)!: description`, then a blank line, a body, and trailers. Types:
  `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `build`, `ci`, `chore`,
  `style`, `revert`. Scope is optional.
- `fix` and `perf` bump patch, `feat` bumps minor, `!` plus a
  `BREAKING CHANGE:` footer bumps major (minor before 1.0); other types do
  not bump. Tags are `vMAJOR.MINOR.PATCH`.
- Release tooling trusts the type. A change that is both `feat` and `fix` is
  two commits; an unclear type or breaking status is asked, not guessed.
  Renames, moves, and formatting are `refactor` or `style`.
- Description: imperative, lowercase after the colon, no trailing period,
  whole subject under 72 characters, stating the behavior change.
- Body: the why and any rejected alternative, never a restatement of the diff.
  References such as `Task: NNN` and `Fixes #123` go in trailers.

- A task closes only after each acceptance item is checked against the diff.
- Deferred or skipped work is recorded when decided, naming its source: a
  tracker issue when a tracker is bound, else a line in the plan backlog.
- Owner guidance on how agents work is committed here or in the runbook;
  agent memory only points to it.
- Every commit in a series builds and passes its targeted tests.
- A copied or synced file keeps its mode (copy preserving it, or restore it
  from the index); read `git diff --summary` for mode changes before a commit.
- Default models, which the owner may change: the top model for the main
  thread, tier-1 design, reviews, and debugging after two failed hypotheses;
  one tier below for docs, tests, lint, CI fixes, git chores and searches;
  another family for review when one is available. Set the model per
  sub-agent, never the session's.
- An issue key or item ID in a message to the owner carries its title or goal.
- An agent's issue, comment or pull request names the agent that generated it.
- Every owner action carries the exact reply text or one complete runnable
  block with absolute paths; a revert never shares a block with the action.
  A default comes first, marked recommended; the run proceeds on it and keeps
  the item open until answered. Each option's reply sits in its own fenced
  block under it, never a pointer to an earlier message. A decision an agent
  may not take alone goes to the owner as `.agentic/templates/review-note.md`.
- Sub-agents get a brief from `.agentic/templates/brief.md`.

## 7. Build and development

`make verify` is the complete local and CI gate; `make help` lists the rest.
Keep local and CI behavior equivalent and every toolchain version explicit.

## 8. Testing

Use Vitest with explicit imports. Run tests through `make test`: plain
`npm test` uses the real HOME, which `src/test-isolation.test.ts` fails.

Policy scripts require regression tests. Keep all tests deterministic and
local. Name automated tests with requirement IDs or record explicit manual
evidence in `docs/records/verification/`.

- A temporary HOME, set by the test target before the test process starts,
  isolates ambient configuration only (absolute paths and account lookup
  still reach the real home); guard-test that HOME is not the real home, and
  run a suite that must not touch the host in an OS sandbox. Only the setup
  of a scratch repository runs git with `-c core.hooksPath=/dev/null`; gates
  run with a PATH holding only the declared toolchain, or with a fake first.
- A signal test resets SIGINT and SIGHUP in its child: a detached launcher
  (`nohup`, or `&` in a script) starts jobs with them ignored, untrappable.
- A fix to a test that damaged the host protects it once no older tree can
  gate there: retire or rebase older branches, worktrees and gate checkouts,
  then tell the owner when restoring what was damaged is safe.
- A rehearsal on shared infrastructure uses its own label and namespace,
  never touches the shared release, tears down every object it made, proves
  no leftovers with the platform's list commands, and reports spend and any
  disruption it caused.

## 9. Tech stack

| Area | Choice | ADR |
| --- | --- | --- |
| Runtime | Node 26.15.0 (`.nvmrc`, checked by `make toolchain`), npm with committed lockfile, exact pins | foundation |
| Language | TypeScript 6.0, strict, NodeNext modules | foundation |
| Test, lint | Vitest; ESLint with typescript-eslint strict type-checked; `git diff --check` for whitespace | foundation |
| Product architecture | Undecided until accepted | Phase 2 |
| External services | None until accepted | Phase 2 |

## 10. What NOT to do

- Do not implement behavior before its required PRD/design/task gates.
- Do not cite a draft, research note, or record as governing, and do not add
  history to a current document.
- Do not add dependencies from memory (verify the registry, review lockfiles)
  or land a dependency or version change the dependency screen has not passed.
- Do not weaken or bypass a failing gate to make a change pass.
- Do not read secrets or commit credentials, transcripts, or sensitive fixtures.
- Do not let shared repository configuration activate machine-local executable
  paths, credentials, or network endpoints.
- Do not hand-type metrics or let an implementing agent be the only verifier.
- Do not force-push, rewrite shared history, or edit merged migrations.
- Do not run the full gate more than once per final tree, or outside
  `scripts/orchestrator/gate-slot.sh` in an unattended run.
- Do not re-apply a branch whose files name its own commits (pins, locks):
  move it onto the target's tip, re-pin there, and land it by fast-forward.
- Do not edit a shell script in place while anything may run it; write a new
  file and rename it over the old one.
- Do not patch an object a tool owns (a release, lockfile, generated file or
  job list); change it through the tool or its declared inputs.
- Do not accept an unknown SSH host key or otherwise trust a new host; report
  the failure and the fingerprint, and the owner verifies it.
- Never read, print, copy, create or move credentials; check owner and mode.
  Using one in place (a tunnel, a logged-in CLI) is fine. Sign-ins, one-time
  codes, payments, terms and private files stay the owner's. Briefs carry no
  secrets; a secret in a diff stops the run.
- Do not edit protected governance with any tool. Write the change as a patch
  under `tmp/patches/`, list it in the task, and give the owner one
  paste-ready `git apply` command.
- Do not make a choice section 3 reserves for an ADR before it is accepted.

## 11. Known limitations

- Remote branch protection, required checks, secret scanning, and bot
  permissions cannot be proven from this checkout; verify them remotely.
- On macOS, `scripts/test_agentic_gates.py` fails in `bounds()`
  (`setrlimit(RLIMIT_AS)`); the Ubuntu CI run is the authoritative gate.
