# Log — Gummy Vault MCP

Events Git cannot show: deployments, external approvals, re-prioritizations,
work abandoned before a commit. Newest on top: date, event, evidence link.

- 2026-12-19: TASK-006 H2 and H3 fast-forwarded onto r03 at 7adde8d7c4c3d43af9d26488057ce088e46b3c57 under the owner's standing yes, relayed as `[CoS relay] all-projects standing-yes: "all-projects standing-yes approved-and-reviewed"` and verified; W87 was presented with the reply `W87 A 7adde8d7c4c3d43a`. Other-family review owed (Codex, Gemini and Grok at their limits).

- 2026-12-16: repository made public (owner decision, Standard tier: public now 80, private plus Pro 74, private until release 66, public after design 65; Claude and Codex scored blind; full history and CI logs scanned clean with gitleaks and a personal-data search). Applied: secret scanning, push protection, private vulnerability reporting, rulesets "Protect main" (no force push or deletion) and "Protect release tags" (no update or deletion), admins may bypass. Review 2026-12-30: nothing personal or secret found public, name not taken.

- 2026-12-16: repository made private until the owner decides to publish; remote controls partly applied (see [foundation verification](verification/foundation.md)). Before publishing, run the remaining steps: rulesets, secret scanning, push protection, private vulnerability reporting.
