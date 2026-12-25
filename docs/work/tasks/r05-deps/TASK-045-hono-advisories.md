---
status: active
release: r05-deps
number: 045
size: S
---

# TASK-045 — Take the patched hono, minimatch and glob-match

## Spec

The lockfile holds versions with published advisories. CI runs `npm audit`,
which fails at any severity once the registry's database lists them.
Governing: the constitution's dependency policy.

- AC-1: the lockfile resolves hono 4.13.28, minimatch 11.0.14 and
  @isaacs/nonrecursive-glob-match 1.1.4, and changes nothing else.
- AC-2: the full gate passes on them.

## Scope

Expected: `package-lock.json`, `CHANGELOG.md`. Not: `package.json`, any other
update, hono 5.

## Dependency screen

All three are transitive, at the lowest patched version, with the same
license and maintainer as before and no new package or install script.
`npm audit signatures` passes; each has a provenance attestation.

| Package | Version | Maturity | Security | Risk | License | Lockfile reviewed by |
| --- | --- | --- | --- | --- | --- | --- |
| hono (runtime, through the MCP SDK) | 4.13.28 | stable, 2026-12-22, under 7 days: fixes advisories | fixes GHSA-mw99-gmf7-9h45 (high), GHSA-fp85-3h2p-83r3 and GHSA-c3fr-c59r-vjqg (moderate); whole diff read: three files changed in each build, no new network, file, credential or execution reach | see below | MIT | Claude (interim); accepted by the owner 2026-12-25 |
| minimatch (dev, through eslint) | 11.0.14 | stable, 2026-12-17, fixes an advisory | fixes GHSA-x3pc-7mcg-p4r2 (moderate); diff searched for new reach, none | lint only, see below | BlueOak-1.0.0 | Claude (interim); accepted by the owner 2026-12-25 |
| @isaacs/nonrecursive-glob-match (dev, through minimatch) | 1.1.4 | stable, 2026-12-17, fixes an advisory | fixes GHSA-5r2g-5pfx-4x5m (moderate); diff searched for new reach, none | lint only, see below | BlueOak-1.0.0 | Claude (interim); accepted by the owner 2026-12-25 |

Reach: loading the MCP SDK's HTTP transport loads one hono file, the
WebSocket helper. The affected files (`hono-base`, `validator`, `jsx/dom`)
are not loaded, so 0.4.0 is not exposed through this server.

| Risk (impact × probability) | Inherent | Residual |
| --- | --- | --- |
| A hijacked release runs code in the server | 5 × 1 = 5 | 5 × 1 = 5; signature and provenance checked, diff read, one file loaded |
| A hijacked dev release runs code at lint time on a developer or CI machine | 4 × 2 = 8 | 4 × 1 = 4; signature and provenance checked, diff searched, no install script |
| The update breaks the HTTP transport | 3 × 1 = 3 | 2 × 1 = 2; the gate covers it |

Highest score 8 inherent, 5 residual; chance of an impact-4+ event low
inherent, very low residual.
Not updating keeps known advisories in the lockfile and lets `npm audit`
stop CI. Building it in-house is not an option: the MCP SDK requires hono.

## Independent review

Interim (Claude, fresh context; does not replace Codex): no code or lockfile
defect; the risk rows for the dev packages were added on its finding.
