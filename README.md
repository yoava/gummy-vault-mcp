# Gummy Vault MCP

[![ci](https://github.com/yoava/gummy-vault-mcp/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/yoava/gummy-vault-mcp/actions/workflows/ci.yml)
[![version](https://img.shields.io/github/v/tag/yoava/gummy-vault-mcp?sort=semver&label=version)](https://github.com/yoava/gummy-vault-mcp/tags)
[![license](https://img.shields.io/github/license/yoava/gummy-vault-mcp)](LICENSE)
![platform: Linux](https://img.shields.io/badge/platform-Linux-blue)

A secure MCP server that lets AI agents read and use a folder of Markdown
notes. Works with Obsidian vaults (unofficial; not affiliated with or endorsed
by Obsidian).

**Status:** 0.1.0: list, search, read, create, edit, move and delete (to a
trash folder) over HTTP behind Cloudflare Access; writes are off by default.
Works with Claude and ChatGPT (unofficial; not affiliated
with or endorsed by Anthropic or OpenAI).

## Running

Requires Node 26.15.0 on Linux (the path resolver refuses other platforms).

```sh
npm ci && npm run build
node dist/cli.js dry-run --config config.yaml   # what would be served, denied counts per rule
node dist/cli.js serve --config config.yaml     # MCP at /mcp on the configured socket
node dist/cli.js --version
```

The server has no public listener and authenticates every request with a
Cloudflare Access assertion. Deploy it behind Cloudflare Tunnel and Access:
[docs/current/runbooks/deploy-cloudflare.md](docs/current/runbooks/deploy-cloudflare.md).

## What the server reads, stores, logs and sends

0.1 has one mode, HTTP, and no optional modules.

- **Reads:** its YAML configuration file; the audit HMAC key file; files
  under the configured root, only through its path resolver, and only those
  of a configured type outside dot folders. It never follows a symlink.
- **Writes** (only with `writes: true`; see below): the notes a caller's
  access rules let it create, edit, move or delete, and the vault's `.trash/`
  folder. It never removes note content.
- **Stores:** the audit log and the HMAC key file (created with mode 0600 if
  missing), both at configured paths outside the root. No index, cache or
  copy of note content. With writes on, deleted notes stay in `.trash/`
  until the owner empties it.
- **Logs:** one JSON line per call to the audit log: time, verified identity
  (issuer and subject), tool, path (or an HMAC of a denied path), returned
  byte count (for a write, the bytes stored), a move's target or a delete's
  trash path, outcome and a reason from a fixed list. Refused requests are
  logged with the failed check. Never a token, raw arguments such as search
  text, or note content. Operational errors go to standard error without
  request content.
- **Sends:** tool results only to the authenticated caller. Its only
  outbound call is an HTTPS GET of the Access team's signing keys
  (`<teamDomain>/cdn-cgi/access/certs`), redirects refused. It never
  forwards a caller's token.

## Writes

Off by default. With `writes: true` the server also offers `create`,
`edit`, `move` and `delete`; it then needs GNU coreutils 9.5 or later (`mv
--update=none-fail --no-copy`) and refuses to start without it.

- `read` returns a `revision`, the SHA-256 of the file's bytes. `edit`
  must cite it and is refused if the file changed since; it takes exactly
  one of `content` (replace the file), `old` and `new` (replace the one
  exact occurrence of `old`) or `append`.
- `create` writes a new text file and never overwrites. Its refusal reveals
  that something exists at the name the caller gave, even a file the caller
  cannot read.
- `move` (also rename) never replaces an existing path, never copies
  across file systems, and keeps a file's type: `a.md` cannot become
  `a.txt`. `delete` moves the file or folder to
  `.trash/<UTC time>-<random>/<path>`; restore it by moving it back.
  `.trash/` is hidden, so callers never see it; the result and the audit
  record both carry that `.trash` path, so the owner can undo the delete.
- Writes keep the read rules: text types only for `create` and `edit`, no
  dot segment, the file size bound, no symlink, hard link, special file or
  other mount anywhere on the path. A folder moves or is deleted only when
  every file in it is servable.
- Access rules grant the write actions (`create`, `edit`, `move`,
  `delete`) like the read ones; see the configuration below. The caller must
  be allowed the action on every path a call touches: both ends of a move,
  a folder with everything in it, and every folder the call would make.
- A write that committed but could not be audited is reported with
  `"auditFailed": true`; from then on every write is refused until the
  server restarts. One whose cleanup (temporary file, sync) failed after it
  committed is reported with `"cleanupFailed": true`.

## Configuration

One YAML file, read once at start; any problem refuses the start and lists
every problem found. [examples/config.example.yaml](examples/config.example.yaml)
documents every option. Access is set by rules
([ADR-003](docs/current/adr/ADR-003-access-rules.md)):

- `principals` name callers by token `issuer` and exactly one of `subject`
  or the `email` claim Cloudflare Access sets; `roles` group them.
- `rules` are unordered. An action (`list`, `search`, `read`, `create`,
  `edit`, `move`, `delete`, or `"*"`) is allowed on a file only when some
  `allow` matching the file grants it, every matching `limit` keeps it, and
  no matching `deny` removes it. Allows select by `path`, `name` and
  `extension` only; limits and denies may also select by frontmatter
  `property`, `tag` and `gitCrypt`, combined with `all`, `any` and `not`.
- A 0.1 `grants` list still loads, converted to rules with a warning; run
  `migrate-config` to rewrite it. A pattern the rules cannot express exactly
  refuses the start.
- `stateDir` (outside the root, writable only by the server's user) keeps
  the last accepted configuration; `ack` accepts a change that widens
  access, turns on writes, adds a type, or changes the root or Cloudflare
  settings. The first start needs the ack `diff --config <file>` prints.

## Documentation

- [Agent guide](AGENTS.md)
- [Constitution](docs/current/constitution.md)
- [Plan](docs/current/plan.md)
- [ADR index](docs/current/adr/README.md)
- [Open decisions](docs/current/open-decisions.md)
- [Document templates](.agentic/templates/)
- [Security policy](SECURITY.md)

Run `make help` for the supported commands.

## License

[MIT](LICENSE)
