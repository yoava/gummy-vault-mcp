# Contributing

Thanks for your interest. This is a small, focused project; contributions are
welcome.

## Getting started

Requires Node 26.15.0 (`.nvmrc`).

```sh
npm ci
make verify
```

`make verify` is the gate CI runs: toolchain check, build with type-check,
lint, and tests. `make help` lists the other targets. Run tests with
`make test`, never plain `npm test`: the target runs them under a temporary
HOME.

## Ground rules

- [AGENTS.md](AGENTS.md) is the contributor guide for humans and agents:
  layout, how to add behavior, design rules, and the task workflow.
- Work that changes behavior cites a requirement in `docs/current/` first;
  open an issue before starting a large change.
- Every new dependency and version passes the screen in the
  [constitution](docs/current/constitution.md): mature, security-reviewed,
  risk-analyzed, and permissively licensed. Open an issue before proposing
  one.
- Never commit credentials, transcripts, or personal data. Examples and
  fixtures use `example.com` and neutral names.
- Commits follow [Conventional Commits](https://www.conventionalcommits.org/):
  `type(scope): description`, imperative, lowercase, under 72 characters.
  `fix` and `perf` bump patch, `feat` bumps minor, `!` with a
  `BREAKING CHANGE:` footer bumps major.
- Run `make verify` before opening a pull request and read your full diff.

## Reporting issues

Include the server version, Node version, transport (stdio or HTTP), your OS
(note WSL setups), and steps to reproduce. For a suspected security issue,
follow [SECURITY.md](SECURITY.md) and do not open a public issue.

By contributing you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
