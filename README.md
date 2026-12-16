# Gummy Vault MCP

A secure MCP server that lets AI agents read and use a folder of Markdown
notes. Works with Obsidian vaults (unofficial; not affiliated with or endorsed
by Obsidian).

**Status:** release 0.1 in development: read-only HTTP mode behind
Cloudflare Access. Works with Claude and ChatGPT (unofficial; not affiliated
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
  of a configured type outside dot folders. It never follows a symlink and
  never writes, moves or deletes a note.
- **Stores:** the audit log and the HMAC key file (created with mode 0600 if
  missing), both at configured paths outside the root. No index, cache or
  copy of note content.
- **Logs:** one JSON line per call to the audit log: time, verified identity
  (issuer and subject), tool, path (or an HMAC of a denied path), returned
  byte count, outcome and a reason from a fixed list. Refused requests are
  logged with the failed check. Never a token, raw arguments such as search
  text, or note content. Operational errors go to standard error without
  request content.
- **Sends:** tool results only to the authenticated caller. Its only
  outbound call is an HTTPS GET of the Access team's signing keys
  (`<teamDomain>/cdn-cgi/access/certs`), redirects refused. It never
  forwards a caller's token.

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
