# Verification — Phase 0 foundation

**Verifier:** owner review of the foundation commit (accepted 2026-12-16); CI on Ubuntu
**Subject:** foundation commit
**Date:** 2026-12-16

## Scope

Scaffold 2.8.3 overlay (gummy-asdlc `release/2.8`), TypeScript toolchain,
`--version` walking skeleton, CI, and the control tests the skill requires.

## Evidence

| Check | Evidence | Result | Notes |
| --- | --- | --- | --- |
| Toolchain pin | `make toolchain` | pass | Node 26.15.0 (LTS, security release) |
| Build, governance, whitespace, type check, ESLint | `make build lint` | pass | |
| Walking skeleton | `src/cli.test.ts` under `make test` | pass | `--version` prints the package version; other input exits 2 |
| HOME isolation | `src/test-isolation.test.ts` | pass | fails as intended under the real HOME |
| Protected-path hook | edit to `Makefile` piped to `scripts/check_protected_paths.py` | pass | exit 2, "Blocked protected governance path"; `src/cli.ts` exit 0 |
| PRD gate | malformed `PRD-001` to `scripts/check_prd.py` | pass | exit 1: missing Status line, no requirements |
| Policy-script tests | `python3 -m unittest scripts/test_agentic_gates.py` | fail on macOS | `bounds()` calls `setrlimit(RLIMIT_AS)`, which macOS rejects (scaffold issue, also in gummy-agent-panel); CI on Ubuntu is the authoritative run |
| CI on Ubuntu | `ci` workflow, run on push for `492d3bf` and `f848b60` | pass | includes the policy-script tests |
| Remote controls | `gh api repos/yoava/gummy-vault-mcp` | partial | private repo on the free plan: wiki off, squash and rebase merge only, delete branch on merge, Dependabot alerts and security fixes on; rulesets (protect `main`, release tags), secret scanning, push protection and private vulnerability reporting need a public repo or GitHub Pro and are not set |

## Dependency screen

All dev-only; nothing ships. Exact pins, lockfile installed with
`--ignore-scripts`; `npm audit` (all dependencies): 0 vulnerabilities; `npm audit signatures`:
all verified, 50 with attestations. 155 packages in the lockfile; the only
install script is `fsevents` (optional, macOS, skipped).

| Package | Version | Maturity | Security | Risk | License | Lockfile reviewed by |
| --- | --- | --- | --- | --- | --- | --- |
| typescript | 6.0.3 | stable, 2026-04-16 | no advisory | low: build only | Apache-2.0 | owner, 2026-12-16 |
| vitest | 5.1.2 | stable, 2026-11-25 | no advisory | low: test only | MIT | owner, 2026-12-16 |
| eslint | 10.16.0 | stable, 2026-11-27 (10.17.0 under 7 days) | no advisory | low: lint only | MIT | owner, 2026-12-16 |
| typescript-eslint | 8.75.0 | stable, 2026-12-07 (8.76.0 under 7 days) | no advisory | low: lint only | MIT | owner, 2026-12-16 |
| @eslint/js | 10.0.1 | stable, 2026-02-06 | no advisory | low: lint only | MIT | owner, 2026-12-16 |
| @types/node | 26.6.11 | stable, 2026-11-26 | no advisory | low: types only | MIT | owner, 2026-12-16 |

Transitive licenses outside the original list, both dev-only: MPL-2.0
(`lightningcss` and its platform builds, through vite), accepted by the owner
under the dev-only exception on 2026-12-16; BlueOak-1.0.0 (`minimatch`,
`@isaacs/nonrecursive-glob-match`), a permissive license the owner added to the constitution's list.

## Disposition

Accepted by the owner on 2026-12-16 (decision process, Light tier): the six
pins over bumping now (eslint 10.17.0, typescript-eslint 8.76.0 and
@types/node 26.6.12 are under 7 days old), TypeScript 7 (typescript-eslint
8.x supports `<6.1.0`) and other tools, accepting that a hijacked dev release
could run code at lint or test time (risk 8 inherent, 4 residual).

- Code reach: not read package by package; covered by `npm audit`, verified
  signatures and installing without lifecycle scripts.
- Remote controls: partial while private, see Evidence.
- Review on 2026-12-22: the three patch bumps arrive through Dependabot; no
  dependency incident is expected before the first release.
