---
status: active
release: r05-userns
number: 050
size: S
prd: PRD-001.R9, PRD-001.R47, PRD-001.R44
---

# TASK-050 — Name the user namespace that hides a folder's owner

## Spec

In a systemd user unit, options such as `PrivateTmp` set up a user
namespace that maps only the unit's own user. Root's `/home` then shows as
owned by `nobody`, and the start refuses it with the advice to `chown` it,
which would be harmful. The refusal stays: the kernel shows root's folder and
a stranger's the same way.

- AC-1: such a refusal names the namespace and the options, and advises
  against `chown`; every other refusal keeps its text.
- AC-2: what is refused does not change.
- AC-3: the runbook warns of these options, and its unit sets none.

## Scope

`src/fs/owner.ts`, `src/fs/user-namespace.ts`, their tests, the runbook's
sections 3 and 7, the changelog. Not: starting under such a unit.

## Plan

- Read `/proc/self/uid_map` only when an owner is refused.
- Rejected: taking the overflow id as root's, also where the folder is not
  writable for this process. A stranger who owns the folder can still
  replace what is below it.
- A start under systemd is checked by hand; the test runs have no user
  manager. The runbook test pins the options that were checked.

## Run log

## Independent review

Pending

## Outcome

Pending
