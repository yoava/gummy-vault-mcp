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

- AC-1: such a refusal names the namespace and, for a systemd user unit, the
  options. Where the owner may be root, no refusal advises a `chown` of a
  system folder, also when the map is missing, malformed or a container's.
- AC-2: what is refused does not change.
- AC-3: the runbook warns of these options, and its unit sets none.

## Scope

`src/fs/owner.ts`, `src/fs/user-namespace.ts`, tests, the runbook's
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

Codex (medium effort) reviewed the first commit, `4baa9b4`: accept with fixes.
It confirmed the refusal: nothing in the process can tell root's folder from
a stranger's there.

- Fixed: advice where the map is missing, malformed or a container's; a test
  that failed as root; "folder" said of a symbolic link; the runbook's and
  changelog's wording on which units are affected; a brittle runbook test.
- Not taken: covering "existing 0.5.0 builds", since none was released. The
  troubleshooting row still names both messages, whatever the version.

## Outcome

Pending
