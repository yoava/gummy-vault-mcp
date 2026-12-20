# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [SemVer](https://semver.org/). Releases 0.1.0 and 0.2.0 are
described in their
[GitHub releases](https://github.com/yoava/gummy-vault-mcp/releases).

## Unreleased

### Changed (breaking)

- Socket folder. A start refuses an `http.socket` whose folder, or any folder
  or link on its path, is owned by another user (root allowed) or writable by
  group or other (a sticky folder above the socket's own excepted), such as a
  folder created under umask 002 or `/tmp` itself. The socket is created at
  `http.socketMode` in the real folder judged; no `chmod` follows the bind.
  Migration: `chmod go-w` the socket's folder, or move the socket into a
  folder only the server's user may write, such as `2750 <user> cloudflared`
  (setgid) from the runbook. A start also refuses a socket folder that does
  not exist (create it with a tmpfiles.d line before the start; `RuntimeDirectory=`
  only in a system unit, since a user unit's lands in `/run/user/<uid>`), and a socket inside the vault
  root, where callers could list it.

### Changed

- Upload checks, on every write route (content, bytes, edit, move) and on
  the svg parts of Office files. Inline `data:` URLs keep passing by type, as
  in 0.3.0 (`image/*`, `font/*`, `audio/*`, `video/*`, `application/font*`,
  `application/x-font*`, in css and in attributes). Newly refused: a data
  URL with a fragment (`#`, which loads a resource document), data on
  `use`, data on a `link` whose `rel` is not icon, shortcut icon or
  apple-touch-icon, data after `@import`, and `+xml` subtypes other than
  `image/svg+xml`. Checked in `href`, `xlink:href`, `src` and the other
  loading attributes, and in css (`url()`, in `style` elements and
  attributes and in presentation attributes such as `filter` and `mask`).
  A raw `#` inside an inline svg in a data URL (`<svg fill='#fff'/>`) counts
  as a fragment and refuses: encode it as `%23`. The fragment rule holds
  everywhere, so an anchor to a `data:` URL with `#`, or prose such as
  `(data: see #3)`, refuses too. A `<meta
  http-equiv>` naming anything but content-type, content-language,
  x-ua-compatible or content-security-policy is refused. The markup check
  also covers the shtml, shtm, xhtm, xsl, xslt, rss, atom, rdf, mml, mathml,
  xbl and xul extensions and the `text/xsl`, `text/x-server-parsed-html`,
  `text/xml-external-parsed-entity`, `application/xml-external-parsed-entity`,
  `multipart/related` and `message/rfc822` media types; mht and mhtml are
  never writable.

## 0.3.0

Breaking changes are marked, each with its migration.

### Changed (breaking)

- Start refusals. `serve`, `dry-run`, `explain`, `audit` and `--prev-config`
  refuse a configuration file not owned by the server's user or writable by
  group or other; a configuration whose last component is a symbolic link; a
  folder or link on the path to the configuration, `stateDir` or
  `audit.keyFile` owned by another user (root allowed) or writable by group
  or other without the sticky bit; and an `http.socketMode` with any bit for
  other users.
  Migration: `chown` the configuration to the server's user and `chmod 600`
  it; `chmod go-w` every folder above it, `stateDir` and the key (`namei -l`
  lists them); set `socketMode: 0o660` with the socket folder
  `2750 <user> cloudflared` (setgid) in place of `0o666`.
- File and folder names. Names with `:`, a `..` prefix, a trailing dot or
  space, a device stem (such as `con`), or an 8.3 shape (`notes~1.md`) are no
  longer listed, read or written, on Linux too.
  Migration: rename those files and folders, or they disappear from every
  tool.
- Platforms. macOS, native Windows, WSL 1, an unknown WSL kernel and a WSL
  vault outside ext4, btrfs and xfs (such as `/mnt/c`) exit 1 before reading
  any file; 0.2.0 ran them as Linux. `diff`, `migrate-config` and
  `--version` run everywhere.
  Migration: run on Linux, or in WSL 2 with the vault in the distro's own
  filesystem.
- MCP paths match the raw request target. An absolute-form target, dot
  segments or a fragment that 0.2.0 answered at `/mcp` now get 404.
  Migration: send the plain path.

### Added

- `http.paths`: the exact paths that serve MCP, default `[/mcp]`. A 0.2.0
  server refuses the key as unknown, so remove it to downgrade.
- Windows through WSL 2.
- `diff` and `migrate-config` warn about a socket mode `serve` refuses.

### Changed

- Uploads refuse more markup, css, svg, PDF and Office content: the
  configured media type decides the check, css with control characters
  refuses, and a quoted css URL refuses in any attribute. Files 0.2.0
  accepted may now refuse.
- Configuration, audit files and `stateDir` refuse under any spelling or
  bind mount of the vault root, and with non-UTF-8 path bytes.
