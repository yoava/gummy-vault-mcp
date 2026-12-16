# Security policy

## Supported versions

Only the latest release gets security fixes. Update to the current release
before reporting, so we are both looking at the same code.

## Reporting a vulnerability

**Please do not open a public issue for a vulnerability.**

Report it privately through
[GitHub's private reporting form](https://github.com/yoava/gummy-vault-mcp/security/advisories/new).

Include reproduction steps, the server version, the transport (stdio or
HTTP), and the token issuer involved.

You'll get an acknowledgement within about a week. This is a spare-time
project with one maintainer, so a fix may take longer, but you'll hear where
things stand.

## How a fix is published

I draft a GitHub Security Advisory on this repository in private, fix the
issue, then publish the advisory, requesting a CVE through GitHub where the
issue warrants one. A security fix never ships silently in a release.

## Threat model

Once the design is accepted, `docs/current/` will document what the server
trusts, reads, stores, and sends.
