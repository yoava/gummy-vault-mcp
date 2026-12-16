# Constitution — Gummy Vault MCP

These non-negotiables are checked at every phase gate. Changes to this file are
a human decision, never an autonomous agent edit.

## Product

- The product shall remain honest about what it does, what it cannot verify,
  and the provenance of material outputs.
- User-visible state changes shall be deterministic or explicitly explain why
  they are not.
- Failure and recovery behavior shall be observable and safe to retry where
  the domain permits it.
- The server shall never serve, index, quote, or log the content or name of a
  file the deny policy denies, on any surface it controls: list, search,
  snippets, read, link targets, errors, audit log, or admin UI. To a caller,
  a denied file and a missing file look the same.
- Every file access shall pass through one path resolver; no tool, index, or
  UI reaches the filesystem another way. Each read and write stays inside the
  configured root and is checked against the policy in force at the moment
  of access, despite concurrent filesystem changes; caches and indexes never
  outlive a policy change.
- When in doubt, the server shall deny: a failure to parse security-relevant
  input, an unknown file type, a symlink, hardlink, or special file, or a rule
  it cannot evaluate denies the file.
- A grant never overrides the deny policy.
- No tool shall remove file content or move onto an existing path: delete
  moves to the vault's trash. Writes are off by default and atomic; create
  never overwrites, and an update applies only if the file has the revision
  the caller read when checked immediately before the atomic commit.
- Every call shall be authorized per identity and recorded in the audit log
  with its outcome and reason. A call to a protected endpoint over a network
  listener, the admin UI included, shall also be authenticated, in every mode,
  including tests and demos; only the discovery and sign-in endpoints that
  establish authentication are public. A stdio process runs as the one local
  identity the operator configures, which no request can change.
- Policy, grants, and tokens change only through the authenticated admin
  surface or the operator's configuration, and every change is audited.
- Audit records hold no credentials or note content, and no caller can alter
  them.
- The server's own outbound calls, redirects included, go only to the
  token-issuer endpoints the operator configures. An optional post-write
  command is the operator's code, documented as running with the operator's
  reach.
- Documentation shall state plainly what the server reads, stores, logs, and
  sends.
- The repository is public: no personal hostnames, domains, machine names,
  paths, emails, or note content; examples use `example.com` and a sample
  vault.
- Vendor names (Obsidian, Claude, ChatGPT) appear only as "works with", marked
  unofficial and not endorsed; never in names, ids, packages, icons, or CSS
  namespaces.

## Quality

- `make verify` is the single complete gate and is mirrored in CI.
- Tests shall trace to accepted requirement IDs or explicit manual evidence.
- Risk-bearing logic shall receive changed-line coverage, mutation, or holdout
  evidence in proportion to the cost of a false green.
- A new component shall land as a reachable walking skeleton before feature
  logic, and dead code shall not accumulate.
- Each component shall do one thing well, logic shall not be duplicated, and a
  mature library shall be preferred over new code (`AGENTS.md` design rules).

## Security

- Secrets live outside the repository at
  `~/.config/gummy-vault-mcp/env`; only the location is documented here.
- Agent credentials are scoped below human credentials and never hold bypass
  rights; an agent merges only after the owner's yes in chat for that pull
  request or under his standing yes as AGENTS.md section 6 defines it.
- Unsupervised automation shall never combine private-data access, untrusted
  content, and external communication.
- Dependency policy: every dependency needs registry verification and human
  lockfile review; an accepted ADR is required only for a significant choice
  (framework, external service, storage format, public contract, or
  load-bearing structural decision), not per package.
- Every new dependency and every version change of one, with the packages it
  pulls in, passes the dependency screen before it lands, and a human accepts
  the result:
  - Mature: a stable release (1.0 or later, not a pre-release, not
    deprecated), actively maintained, widely adopted; the chosen version
    public for at least 7 days unless it fixes a known advisory.
  - Security review: no known advisory, registry signature or provenance
    verified where the ecosystem offers it, no unreviewed install script, and
    the added code read for network, credential, file and code-execution
    reach.
  - Risk analysis: per risk, impact and probability (1-5) and their product,
    inherent and residual; the highest score and the chance of any impact-4+
    event; the value lost by building it in-house instead.
  - Legal review: a permissive license (MIT, Apache-2.0, BSD-2-Clause,
    BSD-3-Clause, ISC, 0BSD, BlueOak-1.0.0) whose full text and copyright notices ship with
    anything distributed; never GPL, LGPL, AGPL or other copyleft,
    source-available, proprietary, or missing terms. Two exceptions, each
    accepted by a human: OFL-1.1 for font files, and MPL-2.0 in a dev-only
    tool that never ships.

  A version change re-runs the security and legal reviews every time, and the
  whole screen for a major version, a new transitive package, or a change of
  license or maintainer.
  The task record that adds or bumps the dependency holds the result in a
  `Dependency screen` section, one entry per package screened: name,
  version, maturity, security review, risk, license, and lockfile reviewed by
  (the human who accepted it).
- Shared repository configuration shall not activate machine-local executable
  paths, credentials, or network endpoints without explicit local approval.

## Cost

- High-judgment models are reserved for requirements, architecture, subtle
  failures, and deep review; precisely described execution uses the standard
  implementation model; mechanical work uses the least expensive adequate
  model.
- Each task starts in a fresh context and loads only relevant artifacts.
- Cost and usage metrics are derived from machine evidence or marked
  unavailable, never reconstructed from memory.
- Model spend runs on the owner's subscription plans; a paid API or hosted
  service needs an ADR. An unattended run stops and asks before weekly usage
  passes `WEEK_CAP` in `scripts/orchestrator/limits.env`.

## Protected paths

Agents never edit these paths without explicit human authorization:

- `docs/current/constitution.md`
- `docs/current/adr/ADR-000-adr-process.md`
- `.agentic/`
- `Makefile`, and `GNUmakefile` and `makefile`, which make reads before it
- `.claude/settings.json`
- `.github/workflows/`
- `.markdownlint.jsonc`
- `scripts/`
- Architecture and dependency-policy files added by accepted ADRs
- Metrics ledgers and holdout evidence

The Claude Code PreToolUse hook blocks file-tool edits to these paths and asks
before any file-tool edit to `docs/current/adr/`. Shell
permissions remain a separate boundary; the hook does not parse arbitrary
shell writes. Other agents must map the boundary to their sandbox or tool
policy. CI and human review remain the independent backstop.
