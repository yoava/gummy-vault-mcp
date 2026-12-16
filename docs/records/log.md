# Log — Gummy Vault MCP

Events Git cannot show: deployments, external approvals, re-prioritizations,
work abandoned before a commit. Newest on top: date, event, evidence link.

- 2026-12-16: repository made public (owner decision, Standard tier: public now 80, private plus Pro 74, private until release 66, public after design 65; Claude and Codex scored blind; full history and CI logs scanned clean with gitleaks and a personal-data search). Applied: secret scanning, push protection, private vulnerability reporting, rulesets "Protect main" (no force push or deletion) and "Protect release tags" (no update or deletion), admins may bypass. Review 2026-12-30: nothing personal or secret found public, name not taken.

- 2026-12-16: repository made private until the owner decides to publish; remote controls partly applied (see [foundation verification](verification/foundation.md)). Before publishing, run the remaining steps: rulesets, secret scanning, push protection, private vulnerability reporting.
