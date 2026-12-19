# Open decisions

Unresolved questions only. Remove a row in the commit that accepts the ADR or
design answering it.

| ID | Decision needed | Needed by | Proposal |
| --- | --- | --- | --- |
| D-02 | Product architecture | feature implementation | Phase 2 ADRs, carrying the owner's ADR-001 to ADR-004 |
| D-03 | npm package name or scope, binary name, Docker image name | first release | owner accepted 2026-12-16, to record in the packaging ADR: unscoped `gummy-vault-mcp` for package and binary, `ghcr.io/yoava/gummy-vault-mcp`; before publishing, a `bin` entry, a `files` allowlist and an installed-tarball smoke test |
| D-04 (done) | README template, CODE_OF_CONDUCT, CONTRIBUTING; Vault MCP icon | first release | logo and colors decided 2026-12-16, fonts 2026-12-17, icon 2026-12-19: the Gummy suite kit at 79641fd (Blueberry flavor; the Peek note icon and a Fraunces lockup, white on dark; Fraunces 600 for headlines, Geist for UI, Geist Mono for code); assets are copied from the kit's main with that commit noted; done 2026-12-19: README lockup, CODE_OF_CONDUCT and CONTRIBUTING follow Gummy Agent Panel's |
