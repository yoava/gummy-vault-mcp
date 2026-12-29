# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [SemVer](https://semver.org/). Releases 0.1.0 and 0.2.0 are
described in their
[GitHub releases](https://github.com/yoava/gummy-vault-mcp/releases).

## 0.5.0

A security release: read the Security section and upgrade. Breaking changes
are marked, each with its migration; the
[upgrade steps](https://github.com/yoava/gummy-vault-mcp/blob/v0.5.0/docs/current/runbooks/deploy-cloudflare.md) give the order.

### Changed

- **Breaking.** A start refuses an `http.origins` entry with a trailing
  slash, which never matched an `Origin` header. Migration: remove the
  slash; with `stateDir` or `--prev-config`, then set the `ack` the start
  prints.
- **Breaking.** `http.socketMode` written with a leading zero (such as
  `0400`, which was read as decimal 400, mode `0o620`) is refused, also by
  `explain`, `audit`, `diff`, `migrate-config` and in a `--prev-config` file.
  Migration: write it as `0o660`. Under `%YAML 1.1`, octal `0660` still
  loads.
- **Breaking.** A start refuses `audit.file`, `audit.keyFile` and the
  accepted state file that do not exist yet and differ only in letter case
  or Unicode form (`straße.log` and `STRASSE.log` count as one). Migration:
  give them different names.
- **Breaking.** A start refuses a configuration file, `--prev-config` file or
  accepted state file with more than one hard link. Migration: remove the
  other names (`find -xdev -samefile` lists them).
- **Breaking.** `serve` reads the socket's mode back after the bind and
  refuses one that is not `http.socketMode`. Migration: remove the default
  ACL on the socket folder, or put the socket on a local file system.
- `search` matches faster.
- `npm run build` deletes `dist/` first.
- The refusals of an out-of-range `http.socketMode` and of a missing
  `stateDir` written with a trailing slash name the fix.
- A start under a non-root user's systemd user unit with an option that sets
  up a user namespace, such as `PrivateTmp` or `ProtectSystem`, is still
  refused, but names those options instead of advising a `chown` of `/home`.
  The runbook warns of them. Where a folder may be root's, the advice to
  `chown` it now excepts system folders.

### Fixed

- A file that grows while it is read is read again, not refused as too
  large.
- A symbolic link as `audit.file` or `audit.keyFile` is refused by name.
- An `edit` that leaves a note holding only the word `absent` or `several`
  is written, instead of answering that the old text was not found or
  occurs more than once.
- A `list` page larger than `bounds.responseBytes` is cut to fit and its
  cursor gives the rest. It failed with "response limit reached", so such a
  folder could not be listed at all.
- `list` accepts every cursor it returned. In a folder whose path passes
  about 1,500 bytes the next page was refused as "invalid arguments".
- **Breaking.** A start refuses a `bounds.timeMs` over 2147483647 (about 24 days), which
  no timer can hold: such a limit ended requests after 1 ms or failed every
  call with "internal error". Migration: use a smaller value.
- A failed `close()` no longer replaces the refusal of a configuration file.
- A configuration path with a missing folder reports an unsafe folder above
  it instead of `cannot open`.
- `--prev-config` is compared with the configuration file that was read,
  even if its path names another file by then.
- `create` and `edit` refuse text with half of a surrogate pair, and a
  request body that is not valid UTF-8 is refused. The damaged characters
  were stored as `U+FFFD` and the write reported as done.
- A stop (`SIGTERM`, `SIGINT`) waits for the calls still running, so a write
  that commits meanwhile is in the audit log; it was missing before. A
  write still queued is refused and recorded with the reason `stopping`. A
  second signal of the same kind still ends the process at once.

### Security

- A limit or deny on a `property` or a `tag` now also applies to a note that
  spells the name, value or tag another way that looks the same: in another
  Unicode form or full-width letters, with an invisible or control character
  (a zero-width space, a soft hyphen, an emoji variation selector), another
  kind of space or hyphen, spaces at either end or, for a value, other
  letter case. One on `❤️` missed a note holding `❤`. Under `not`, such a
  note stays restricted, so the upgrade opens no note. The README lists what
  such a rule still does not match.
- Frontmatter holding a line end that only some readers know, such as a
  carriage return without a line feed, has unknown properties and tags, so
  every limit or deny over them applies.
- **Breaking.** Office uploads are checked as Office reads them. A Word field must lie
  within one scope (any element Word may drop, keep whole or refill)
  and one tracked change or none, its code text alone in
  WordprocessingML; a formula holds text or elements, not both; a formula naming another workbook
  and a workbook, DDE or OLE link in any part refuse; a Word mail merge
  refuses; and an XML part
  must be one root element whose elements nest. A file that passed an
  earlier release could load content from outside it when opened in
  Office. Migration: accept the tracked changes of a field whose code was
  edited with tracking on, and remove links to other workbooks and mail
  merge data, then upload again.
- **Breaking.** A `create` or `edit` of a note git-crypt covers is refused
  unless the same filter covers the hidden temporary file the content is
  first written to, or git ignores that file. Before, the file was named
  `.gvm-<random>` with no extension, so under a pattern such as `*.md` a
  commit during the write, or after a crash left the file behind, stored
  the note in clear text. The file now keeps the note's extension, which
  folder and extension patterns cover. Migration: when a pattern names
  single files, add `.gvm-*` to the vault's `.gitignore`. After upgrading,
  delete any `.gvm-*` file left in the vault, and look for committed ones
  with `git log --all --name-only -- ':(glob)**/.gvm-*'`.
- **Breaking.** svg, html and other markup that declares an encoding other than UTF-8
  (a `<meta>` or `<link>` charset, or an XML declaration's `encoding`) is
  refused as active content: a browser would read other text than the
  server checked. Save the file as UTF-8 and declare `utf-8`, or remove
  the declaration.
- **Breaking.** A css file that opens with an `@charset` other than UTF-8 is refused the
  same way. Save it as UTF-8 and declare `utf-8`, or remove the `@charset`.
- The audit log records every refusal of an authenticated request that no
  tool handles, with the event `request` and no text the caller sent:
  `unknown-tool` (a tool the server does not offer, including a write tool
  with writes off), `unknown-path` (404), `bad-method` (405), `over-limit`
  (413) and `bad-request` (a body that is not JSON, a JSON-RPC batch, a body
  cut short, and what the MCP layer refuses: 406, 415, an invalid message,
  invalid parameters, an unknown method or a `tools/call` sent as a
  notification).
- A declared `Content-Length` over `bounds.requestBytes` is refused with
  413 before `100 Continue`.
- A request whose client goes away before its body is complete is dropped
  at once.
- A request with an `Expect` header other than `100-continue` is signed in,
  audited and served like any other; it got 417 with no audit record.
- A request pipelined behind a refusal that closes the connection no longer
  runs.
- The lockfile takes hono 4.13.28 (GHSA-mw99-gmf7-9h45, high, and two
  moderate advisories). The server loads none of the affected code.
- **Breaking.** Path limits. Every tool refuses a path segment over 255
  UTF-8 bytes, a path over 4096 bytes (both measured in NFC) and a path
  over 32 segments as "not found"; `list` and `search` skip a folder
  deeper than 32 segments, and the vault walk holds at most 32 folders
  open, so a deep chain of folders no longer makes every `list` and
  `search` time out. No write makes or moves anything (each entry of a
  moved folder, a delete's `.trash/` path) to a path whose absolute form
  with `/.gitattributes` appended exceeds 4095 bytes, and a `create` or
  `move` keeps 33 bytes more for the `.trash/` path, so every note the
  server makes can be deleted through it. Migration: move a note deeper
  than 32 segments, under a longer name, or within 33 bytes of the limit
  to a shorter path outside the server; after upgrading from 0.4.0,
  remove by hand any folder chain whose absolute path passes 4095 bytes.
- `move` and `delete` no longer tell a hidden folder from a missing one.
  Dot and refused segments are refused before anything is opened, and any
  failure before the policy allows a write answers "not found" instead of
  "internal error"; the audit record names the hashed path.
- A folder `move` or `delete` past `bounds.searchFiles` entries answers
  "not found" instead of "file limit reached", which let a caller count
  the entries hidden from it.
- A vault outside git no longer loses content writes after a folder chain
  past the system's path limit is moved in: the git-crypt scan skips a
  folder too long to open by name.
- `mv`'s failure message is matched only where no file name can reach, so
  a name can no longer turn another failure into "already exists" or
  "not found".
- The audit record of a call that failed with an error carries the hash
  of each path it named.
- **Breaking.** Casefold spellings. A limit, a deny and the built-in dot-folder rule
  now match the spellings a Linux casefold folder (ext4 or f2fs
  `chattr +F`) opens as the same file: case folding is repeated until
  stable (`ẞ` matched neither `ss` nor `SS` before), and invisible
  default-ignorable characters (U+00AD, U+200B and others) are dropped
  between folds, so `pass\u00ADwords/`, `\u200B.obsidian/` or
  `υγε\u0345\u034F\u0301α/` no longer escapes a restriction there. A
  path segment that is empty, `.` or `..` once they are dropped is
  refused. Allows still need the exact spelling. Two spellings still
  escape on such a folder: one composing across a glob's literal and
  wildcard (`e*` misses `éx.md` for a file named `e\u200B\u0301x.md`),
  and one a `not` selector exempts because it is decided on the spelling
  asked (`not: { path: [/shared/] }` lets `shared/x.md` reach a folder
  named `Shared`); refusing a casefold vault at start is planned to close
  both. Migration: rename a file a rule now matches, or change the rule.
- **Breaking.** Limits name callers exactly. A limit keeps actions only for a
  caller an entry names by subject or exact email; an email that only folds
  to the caller's (another case, `straße` for `strasse`) no longer keeps
  them. Denies still match the folded email. Migration: write the email as the
  token carries it, or name the subject.
- **Breaking.** Frontmatter over 8 KiB (was 64 KiB) is not parsed; its
  properties and tags are unknown, so every limit or deny over them matches
  the note. Parsing 64 KiB of crafted YAML blocked every request for up to a
  second. Migration: shorten the frontmatter.
- A note holding a long run of combining marks no longer stalls the
  server: searching a 256 KiB one blocked every request for over 10 s.
- A note near 8 MiB that is one unbroken `#tag` has unknown tags, so every
  limit or deny over tags matches it; before, every `list` and `search`
  that needed its tags failed with "internal error".
- The cache of tags and properties counts the memory they take, not only
  the size of the notes. About 9,000 notes of 8 KiB of crafted frontmatter
  filled a 1 GiB heap and ended the server.
- `bounds.timeMs` also stops a `list` or `search` busy with a batch of
  notes, and other requests run meanwhile. Before, the time was checked
  only between batches: with a 1 s limit, notes with crafted frontmatter
  held every request for up to 8 s.

### Changed (breaking)

- **Breaking.** A start, and `dry-run`, with neither `stateDir` nor `--prev-config` is
  refused; before, it only warned that no widening was checked. Migration:
  set `stateDir`, then the `ack` `dry-run` prints.
- `?` in restrictions. A limit or deny using `?` in a `path` or `name` glob,
  directly or through a named selector, refuses the start: `?` matched one
  UTF-16 code unit, so `draft-?.md` missed `draft-😀.md`. A 0.1 `!` exclusion
  using `?` no longer converts. Migration: write `*` instead (under `not`
  it restricts less, so check those rules), or `\?` for a literal question
  mark, then set the `ack` the start prints. A state 0.4 recorded with such
  a `?` still loads.
- A rule whose `path` glob holds more than three `**` segments refuses the
  start: a caller could name a made-up path that took five of them several
  seconds to judge, while every other request waited. Migration: write fewer
  `**`, or name the folders. A state 0.4 recorded with such a glob still
  loads.
- A `path` or `name` glob that is empty, starts with `!` or `#`, or has a `.`
  or `..` segment once its default-ignorable characters drop refuses the
  start. Migration: remove those characters. A state 0.4
  recorded with such a glob still loads.
- A file or folder whose name starts with `.` once its default-ignorable
  characters are dropped (`\u200B.obsidian`), or whose name is empty, `.`,
  `..` or a refused name once they are, is no longer served on any
  filesystem. Migration: rename it.

## 0.4.0

General availability on Linux and on Windows through WSL 2. Breaking
changes are marked, each with its migration.

### Security

- Writes under git-crypt (breaking for a vault under git-crypt without
  the setting). `create`, `edit` and `move` refuse to put content at a
  path a `filter=git-crypt` or `filter=git-crypt-<key>` attribute covers
  unless the vault's repository sets that filter's `required` to true.
  Without it, a failed git-crypt filter lets a later commit store the
  note in clear text. A write is also refused while coverage is unknown:
  a vault inside a repository where `git` is missing or fails, or a
  vault outside any repository whose `.gitattributes` names git-crypt.
  A vault with no `.git` entry from its root up is in no repository:
  git is not run and writes need no `git`. Reads and uncovered paths
  are unchanged. Migration: in the vault's repository run
  `git config filter.git-crypt.required true` (for a named key,
  `git config filter.git-crypt-<key>.required true`), and keep `git` on
  the server's `PATH` when the vault is in a repository; no restart is
  needed.
- **Breaking.** Socket group. A socket whose mode gives its group access
  (such as `0o660`) takes its folder's group under a setgid folder and the
  server's group otherwise, and nothing checked which group that was: a
  folder with a broad group (such as `users`) let every member connect. The
  new key `http.socketGroup` (a group name, resolved with `getent group`, or
  a numeric gid) names the group the socket must get. A start refuses a
  socket mode with any group bit and no `http.socketGroup`; a name that does
  not resolve; a socket that would get another group, before the bind; and a
  socket that got another group, which it closes and removes. `dry-run`,
  `explain` and `audit` refuse alike; `diff` and `migrate-config` warn only of
  a mode that gives the group access with no `http.socketGroup`. The
  key is optional with `0o600` (checked when set) and an error with `host`
  and `port`.
  Migration: add `socketGroup: <group>` (for the runbook's setup,
  `socketGroup: cloudflared`) wherever `http.socketMode` gives the group a
  bit, or set `socketMode: 0o600`. If the start then names another group,
  make the socket folder `2750 <user> <group>` (setgid).
- Moves and deletes out of git-crypt coverage (breaking for a vault
  under git-crypt whose `.trash/` is neither covered nor ignored).
  `move` refuses to take a file a git-crypt attribute covers to a path
  none covers, and `delete` refuses to trash one unless its
  `.trash/<UTC time>-<random>/<path>` destination is covered or ignored
  by git; a later commit would store the note in clear text. Every file
  of a moved or deleted folder is judged, and unknown coverage at either
  end refuses. Uncovered notes, and vaults without git-crypt or outside
  a repository, are unchanged. A covered trash path needs its filter's
  `required` setting, like any covered path content lands at. A
  covered note is also refused a destination, trash included, under a
  different git-crypt key. Inside a repository a delete now needs
  `git` to answer, and a delete in a nested repository is refused.
  Migration: add
  `.trash/** filter=git-crypt diff=git-crypt` to the `.gitattributes` at
  the vault root, or `.trash/` to `.gitignore` (with more than one
  git-crypt key, use `.gitignore` only); to take one note out of
  coverage, change `.gitattributes` first or move it outside the server.

### Changed (breaking)

- Start refusals, each before any audit file, key or accepted state is
  created. `serve`, `dry-run`, `explain` and `audit` exit 1 on a platform
  other than Linux, macOS and Windows (FreeBSD, for example); an
  `audit.file` folder or link on its path owned by another user (root
  allowed) or writable by group or other without the sticky bit; the
  configuration, `--prev-config`, `audit.file`, `audit.keyFile` or the
  accepted state file coinciding; a path in the configuration that is not
  absolute (the configuration filename on the command line may be relative); and `..`
  after a folder that does not exist. `dry-run` with `writes: true` now
  refuses without a GNU `mv`, as `serve` does, and `serve` checks `mv`
  before it creates the audit log or key.
  Files that exist are compared by device and inode too, so a hard link or
  another spelling of one file on a case-insensitive volume counts as the
  same file; files not created yet are compared by spelling only.
  Migration: move an audit log out of `/var/log` (stock Ubuntu has it
  `root:syslog` 0775; use `/var/lib/<name>`, or `StateDirectory=` under
  systemd) and never `chmod go-w /var/log`, which breaks rsyslog; `chmod
  go-w` any other folder above the log; give each file its own path; fix a
  configuration others could write by replacing it (new file, mode 600,
  `mv` over the old), not by `chmod` alone.
- Request targets and paths. A request target holding `#` answers 404 once the origin and
  authentication checks pass, and
  an `http.paths` entry over 256 characters refuses the start.
  Migration: shorten the entry; clients never send `#` in a target.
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

- PDF upload check. The number after the last `startxref` is read as PDF.js
  reads it, so a comment before the offset counts as no offset and the file
  passes only if a reader's rebuilt table is safe to trust (as for any
  unreadable offset).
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
  as a fragment and refuses: encode it as `%23`. An inline type
  above refuses with a `#` on an anchor too. The css check reads the whole
  text, so any `data:` URL that starts right after a quote or `(` and holds
  a `#` refuses wherever it stands: a quoted anchor `href`, or prose such
  as `(data: see #3)`. A `<meta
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
- Platforms. macOS, native Windows, WSL 1 and an unknown WSL kernel exit 1
  before reading any file. A WSL vault outside ext4, btrfs and xfs (such as
  `/mnt/c`) exits 1 after the configuration is read and before any note is.
  0.2.0 ran them all as Linux. `diff`, `migrate-config` and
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
