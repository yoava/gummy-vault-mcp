<!-- Lockup files: Gummy brand kit at 79641fd. -->
# <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/vault-mcp-white.svg"><img src="docs/assets/brand/vault-mcp-color.svg" alt="Gummy Vault MCP" height="48"></picture>

[![ci](https://github.com/yoava/gummy-vault-mcp/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/yoava/gummy-vault-mcp/actions/workflows/ci.yml)
[![version](https://img.shields.io/github/v/tag/yoava/gummy-vault-mcp?sort=semver&label=version)](https://github.com/yoava/gummy-vault-mcp/tags)
[![license](https://img.shields.io/github/license/yoava/gummy-vault-mcp)](LICENSE)
![platform: Linux, Windows through WSL 2](https://img.shields.io/badge/platform-Linux%20%7C%20WSL%202-blue)

A secure MCP server that lets AI agents read and use a folder of Markdown
notes. Works with Obsidian vaults (unofficial; not affiliated with or endorsed
by Obsidian).

**Status:** 0.5.0, general availability: list, search, read, create,
edit, move and delete (to a trash folder) over HTTP behind Cloudflare Access, per-action access rules by
path, name, type, frontmatter property and tag, and uploads of images,
audio, video, PDF and Office files; writes are off by default. Runs on
Linux and on Windows through WSL 2. A start refuses a configuration, folder
or socket other users could change, and a write is refused where git could
store a git-crypt note in clear text (see [CHANGELOG.md](CHANGELOG.md)).
Works with Claude and ChatGPT (unofficial; not affiliated
with or endorsed by Anthropic or OpenAI).

## Running

Requires Node 26.15.0 on Linux, or on Windows inside WSL 2 (see
[Platforms](#platforms)).

```sh
npm ci && npm run build
cp examples/config.example.yaml config.yaml   # then edit it
chmod 600 config.yaml
chmod go-w . ~ ~/.config   # every folder above the configuration, stateDir and the audit key: not writable by group or other; `namei -l <path>` lists them
node dist/cli.js dry-run --config config.yaml   # what would be served, denied counts per rule
node dist/cli.js diff --config config.yaml      # prints the `ack:` line; set it in config.yaml, or the first serve refuses (exit 3)
node dist/cli.js serve --config config.yaml     # MCP at /mcp on the configured socket
node dist/cli.js explain --config config.yaml --as owner --action read --path notes/a.md   # which rules decide
node dist/cli.js explain --config config.yaml --as owner --action move --path notes/a.md --to notes/b.md   # a move: both ends
node dist/cli.js audit --config config.yaml --as owner --list   # what a caller can reach
node dist/cli.js diff --config old.yaml new.yaml   # what a change widens
node dist/cli.js migrate-config --config legacy.yaml > rules.yaml   # prints a 0.1 file's grants rewritten as rules; legacy.yaml is not changed
node dist/cli.js --version
```

Exit codes: 0 ok, 1 error, 2 usage error, 3 `diff` found widenings or
`serve` refused a widening without its ack.

The server has no public listener and authenticates every request with a
Cloudflare Access assertion. Deploy it behind Cloudflare Tunnel and Access:
[docs/current/runbooks/deploy-cloudflare.md](docs/current/runbooks/deploy-cloudflare.md).

## Platforms

| Host | Status |
| --- | --- |
| Linux | Supported |
| Windows | Through WSL 2 only, with the vault in the distro's own filesystem |
| macOS | Unsupported until the native addon ([ADR-004](docs/current/adr/ADR-004-cross-platform.md)) |

On macOS, native Windows, an unsupported WSL and any other platform (FreeBSD, for
example), `serve`, `dry-run`,
`explain` and `audit` exit 1 with one line before reading any file;
`--version`, `diff` and `migrate-config` run as on Linux. A vault shared
into a Linux VM or container from a macOS or Windows host is unsupported.

### Windows through WSL 2

1. In an administrator PowerShell: `wsl --install -d Ubuntu-26.04`;
   `wsl --list --verbose` must show the distro at version 2. Ubuntu 24.04's
   coreutils (9.4) is too old for `writes: true`.
2. In the distro, turn on systemd if it is off: add `[boot]` and
   `systemd=true` to `/etc/wsl.conf`, then run `wsl --shutdown` from
   Windows.
3. In the distro, install Node 26.15.0, then clone and build the server in
   your home folder, not under `/mnt/c`.
4. Keep the vault in the distro's own filesystem, such as `~/vault`.
5. Run the server and `cloudflared` inside the distro as systemd services:
   [docs/current/runbooks/deploy-cloudflare.md](docs/current/runbooks/deploy-cloudflare.md).

Windows apps such as Obsidian open the vault at
`\\wsl.localhost\<distro>\home\<user>\vault`. Caveats:

- They write as the distro's default user; run the server as that user so
  it can read and change what they write.
- They write alongside the server. An edit through the server whose
  revision no longer matches the file is refused, so nothing is
  overwritten unseen, but the caller must read the file again.
- Over `\\wsl.localhost`, Obsidian can be slow or fail.
- The vault is reachable only while the distro runs.

Under WSL, a root whose filesystem is not ext4 (or ext2, ext3), btrfs or
xfs is refused, at load and again on the opened root folder: a vault under
`/mnt/c` fails with `root: filesystem type 0x1021997 is not supported under
WSL`. The check covers the root's own mount only: a filesystem mounted
below the root is read by the reader and refused by the writer, and is
unsupported.

Supported profile: WSL 2 with Microsoft's stock kernel, whose release
(`uname -r`) ends in `-microsoft-standard-WSL2`. WSL 1, or a kernel that
names Microsoft or registers WSL interop (`/proc/sys/fs/binfmt_misc/WSLInterop`
or `WSLInterop-late`) without that ending, is refused as an unsupported or
unknown WSL. A custom kernel with neither marker cannot be told from native
Linux: it runs as Linux, without the filesystem check.

## What the server reads, stores, logs and sends

The server has one mode, HTTP, and no optional modules.

- **Reads:** its YAML configuration file; the audit HMAC key file; files
  under the configured root, only through its path resolver, and only those
  of a configured type outside dot folders; the last accepted configuration
  in `stateDir`. It never follows a symlink inside the root. On every platform it refuses a
  path segment that starts with `..` (a macOS resource fork), holds `:`,
  ends in a dot or space, is a Windows device name with or without an
  extension, spaces before its dot included (`CON`, `NUL.md`, `NUL .md`,
  `COM1`, `LPT²`, `CONIN$`), or is spelled like an 8.3
  short name (`PROGRA~1`); such a file is never served, written, listed or
  searched, and a folder holding one is neither moved nor deleted. The same
  holds for a segment over 255 UTF-8 bytes and for a path over 32 segments
  or 4096 bytes: a deeper folder is neither listed nor searched.
- **Runs:** when `http.socketGroup` is a name, `getent group <name>` at
  load; with writes on, `mv` to move files; with writes on, or when a
  rule selects by `gitCrypt`, and only when a `.git` entry exists at the
  root or above it, `git rev-parse`, `git check-attr`,
  `git config --get` and `git check-ignore` in the vault's repository,
  to learn which files git-crypt covers, whether its filter is required
  and whether git ignores a trash path. Nothing else.
- **Writes** (only with `writes: true`; see below): the notes a caller's
  access rules let it create, edit, move or delete, and the vault's `.trash/`
  folder. It never removes note content.
- **Stores:** the audit log, the HMAC key file (created with mode 0600 if
  missing) and the last accepted configuration (in `stateDir`), all at
  configured paths outside the root. No index, cache or
  copy of note content. With writes on, deleted notes stay in `.trash/`
  until the owner empties it.
- **Logs:** one JSON line per call to the audit log: time, verified identity
  (issuer and subject), tool, path (or an HMAC of a denied path), returned
  byte count (for a write, the bytes stored; for a create, also the media
  type), a move's target or a delete's trash path, outcome and a reason from
  a fixed list. Refused requests are
  logged with the failed check. After sign-in the reason is `unknown-path`,
  `bad-method`, `over-limit` (body), `unknown-tool` (a tool the server does
  not offer; the name is not logged) or `bad-request` (anything else the
  server or the MCP layer refuses before a tool runs). Never a token, raw arguments such as search
  text, or note content. What Node refuses before a request can be read
  (malformed HTTP, headers over 16 KiB or too slow) and a `CONNECT` request,
  whose connection is closed unanswered, are not logged.
  Operational errors go to standard error without request content.
- **Sends:** tool results only to the authenticated caller. Its only
  outbound call is an HTTPS GET of the Access team's signing keys
  (`<teamDomain>/cdn-cgi/access/certs`), redirects refused. It never
  forwards a caller's token.

## Writes

Off by default. With `writes: true` the server also offers `create`,
`edit`, `move` and `delete`; it then needs GNU coreutils 9.5 or later (`mv
--update=none-fail --no-copy`) and refuses to start without it, `dry-run`
too, before `serve` creates the audit log or key. A vault inside a git
repository needs that repository to belong to the server's user, and a
missing or failing `git` there refuses every write.

- `read` returns a `revision`, the SHA-256 of the file's bytes. `edit`
  must cite it and is refused if the file changed since; it takes exactly
  one of `content` (replace the file), `old` and `new` (replace the one
  exact occurrence of `old`) or `append`.
- `create` writes a new file and never overwrites: a text file from
  `content`, or an attachment from `bytes` (see Uploads below).
- Write refusals reveal, at names the caller supplied, what the caller may
  not see: a file at a create or move target; a file where the caller named
  a folder in a create or move path; and that a folder being moved or
  deleted holds a file hidden from the caller. A move or delete of a folder
  holding more than `bounds.searchFiles` entries answers "not found", as
  the count includes entries hidden from the caller.
- No write makes or moves anything to a path whose absolute form, with
  `/.gitattributes` appended and room for its `.trash/` path (33 bytes
  longer), exceeds 4095 bytes; such a write is refused as "not found".
  A note made outside the server within 33 bytes of that limit cannot be
  deleted through the server; move it to a shorter path outside the
  server.
- `move` (also rename) never replaces an existing path, never copies
  across file systems, and keeps a file's type: `a.md` cannot become
  `a.txt`. `delete` moves the file or folder to
  `.trash/<UTC time>-<random>/<path>`; restore it by moving it back.
  `.trash/` is excluded from listing and reading; the result returns that
  `.trash` path to the caller, and the audit record carries it too, so the
  delete can be undone.
- Writes keep the read rules: text types only for `edit`, text or upload
  types for `create`, no dot segment (so nothing under `.obsidian/` is ever
  written), the file size bound, no symlink, hard link, special file or
  other mount anywhere on the path. A folder moves or is deleted only when
  every file in it is servable.
- No write (create from `content` or `bytes`, edit, or move target) makes
  a never-written type (see Uploads) in any path segment, whatever `types`
  lists, since a folder named `x.app` runs as a program, or a name holding
  a bidirectional control character (Unicode `Bidi_Control`), which can
  make `x.exe` read as `x.txt`.
- Security feature: no `create`, `edit` or `move` puts content at a path
  git-crypt covers (a `filter=git-crypt` or `filter=git-crypt-<key>`
  attribute) unless the vault's repository sets that filter's `required`
  to true: `git config filter.git-crypt.required true` in the repository
  (`filter.git-crypt-<key>.required` for a named key). Without the
  setting, git commits a file in clear text when its git-crypt filter
  fails (a locked clone, git-crypt not installed), so a later commit
  could store the note unencrypted; with it, that commit fails. A folder
  move is refused when any file in it would land at such a path. The
  server reads the setting from the repository's own configuration
  (system and global git configuration do not count) on every such
  write. A write is also refused when coverage cannot be
  determined: a vault inside a repository where `git` is missing or
  fails, or a vault outside any repository whose `.gitattributes` names
  git-crypt, or a path inside a repository or submodule nested under
  the root, which the vault's repository does not commit. A vault with
  no `.git` entry from its root up is in no repository: git is not run,
  and a host without `git` writes there; that includes a work tree whose
  git dir is reached only through `--git-dir` or `core.worktree`.
  Coverage counts only the repository's own attributes
  (`.gitattributes`, `info/attributes`, a repository-local
  `core.attributesFile`), not a user or global attributes file, and the
  setting is read as it stands at the write, conditional includes
  (`includeIf`) included.
  Reads and paths git-crypt does not cover are unaffected; the refusal
  tells a caller that the path is covered only once it may otherwise
  write there.
- Security feature: a `create` or `edit` first writes the content to a
  hidden temporary file beside the note (`.gvm-<random>` with the note's
  extension). When git-crypt covers the note, the write is refused unless
  the same filter covers that file or git ignores it: a commit during the
  write, or after a crash left the file behind, would otherwise store the
  content in clear text. Folder and extension patterns (`secret/**`,
  `*.md`) cover it; for a pattern that names single files, add `.gvm-*`
  to `.gitignore`.
- Security feature: a `move` or `delete` never takes a note out of
  git-crypt coverage. A `move` is refused when a file it moves (the
  file, or any file in a moved folder) is covered where it lies and not
  where it would land; a `delete` is refused when a file it trashes is
  covered and its `.trash/<UTC time>-<random>/<path>` destination, the
  exact path the server is about to use, is not. A later commit would
  store that note in clear text. The ways out are deliberate:
  - change `.gitattributes` so the note is no longer covered, and the
    move or delete is then allowed;
  - move or delete it outside the server, with an editor or git;
  - for `delete`: cover the trash with git-crypt
    (`.trash/** filter=git-crypt diff=git-crypt` in `.gitattributes`,
    under the same key as the note),
    or ignore it (`.trash/` in `.gitignore`). An ignored trash path
    allows a delete only: git ignores by its own rules (`.gitignore`,
    `info/exclude`, a repository-local `core.excludesFile`), read at the
    delete, and a file already tracked is not ignored.

  A `move` or `delete` is also refused when a file covered where it
  lies would land at a path a different git-crypt filter covers
  (another key: `filter=git-crypt` against `filter=git-crypt-<key>`),
  an ignored trash path included: a later commit would encrypt the note
  for other readers. Ways out: change `.gitattributes` so both paths
  are under the same key or the note is no longer covered, or move or
  delete it outside the server.

  Covered to covered under the same key and uncovered to anywhere are
  allowed; a covered destination, a trash path included, still needs
  its filter's `required`, so a delete into a trash covered by a filter
  without it is refused. Unknown coverage at either end refuses, as
  above. With no repository, nothing changes. Inside a repository,
  with or without git-crypt coverage, a delete now needs git to answer
  like any other write: a write, delete included, is refused while
  `git` is missing or fails, and so is a write into, or a move or
  delete of a note in, a repository nested under the root.
- Access rules grant the write actions (`create`, `edit`, `move`,
  `delete`) like the read ones; see the configuration below. The caller must
  be allowed the action on every path a call touches: both ends of a move,
  a folder with everything in it, and every folder the call would make.
  No write may make a matching limit or deny stop matching a file, and no
  move may give its caller an action on a moved file that it lacks at the
  source. A move may still widen another principal's access through an
  allow at the target: restrictions, not allows, protect sensitive files.
- A write that committed but could not be audited is reported with
  `"auditFailed": true`; from then on every write is refused until the
  server restarts. One whose cleanup (temporary file, sync) failed after it
  committed is reported with `"cleanupFailed": true`.

## Uploads

With writes on, `create` with `bytes` (standard base64 with padding, instead
of `content`) writes an attachment a note can embed with `![[name.png]]`.
The path's extension decides the type; access rules decide where, as for any
create: [examples/uploads.example.yaml](examples/uploads.example.yaml) lets
an agent upload into `attachments/` only.

- Types: `uploadTypes` governs writes from `bytes` only; svg, html and css
  written from `content` follow the text-type rule like any text file,
  plus the script check below. A
  built-in allowlist that configuration can only narrow: png, jpg,
  jpeg, gif, webp, avif, heic, bmp, tiff, pdf, docx, xlsx, pptx, odt, ods,
  odp, mp3, m4a, wav, ogg, flac, mp4, mov, webm, svg, html, htm and css. A
  type is uploadable only when `types` maps it to its media type (the
  defaults cover png, jpg, jpeg, gif, webp and pdf; the uploads
  example's `types` maps the rest except htm, and its `uploadTypes`
  allows a subset) and, when set, `uploadTypes` names it.
- Never written as a file name, from `bytes` or `content`, by edit or by
  move, whatever the configuration: js, mjs, cjs, xhtml, svgz;
  macro-enabled, add-in and legacy binary Office files (docm, xlsm, pptm,
  dotm, xltm, potm, xlsb, xlam, ppam, ppsm, sldm, xla, doc, xls, ppt, dot,
  xlt, pot); archives and disk images (zip, 7z, rar, tar, gz, cab, iso,
  img, zst, lz, xar and others); installers (msi, msix, appx, apk, deb,
  rpm, whl, dmg, pkg); executables, scripts and shortcuts (exe, dll, com,
  scr, pif, cpl, msc, app, jar, sh, bash, zsh, fish, bat, cmd, ps1, psm1,
  vbs, vbe, jse, wsf, wsh, hta, py, rb, pl, php, scpt, applescript,
  workflow, terminal, command, lnk, url, reg, inf); web archives (mht,
  mhtml). A folder (one a create
  makes, or a moved folder) is refused only when it ends in a macOS
  bundle extension that runs code: app, workflow, action, bundle, plugin,
  kext, prefpane, saver, qlgenerator, framework, scptd, mpkg, pkg, xpc or
  appex; `example.com/` passes.
- Size: at most `bounds.uploadBytes` decoded (default 2 MiB) and
  `bounds.fileBytes`. The request carries base64, 4/3 of the file, so
  `bounds.requestBytes` (default 3 MiB) must exceed 4/3 of `uploadBytes`
  plus about 64 KiB.
- svg and html are stored and returned as data, never rendered by the
  server: it serves no pages, only JSON MCP responses marked `nosniff`.
  They are opt-in, and every write of svg, html, htm or css, of shtml,
  shtm, xht, xhtml, xml, xsl, xslt, rss, atom, rdf, mml, xhtm,
  mathml, xbl or xul text, or of any
  extension `types` maps to `text/css`, `text/html`, `text/xml`,
  `application/xml`, `text/xsl`, `text/x-server-parsed-html`,
  `text/xml-external-parsed-entity`, `application/xml-external-parsed-entity`,
  `multipart/related`, `message/rfc822` or a `+xml` type (from
  `bytes`, from `content`, an edit's result, or a move from another
  extension) is refused when it holds something that runs script once
  the file is opened in a browser (see Upload safety); xml gets the
  markup rule, so an element named `object` or `base` refuses there too,
  and a file whose extension and configured type select markup and css
  gets both rules. A file moved to
  another extension must pass that extension's content check (the
  upload check for an uploadable type), refused with a fixed message
  that does not echo the content; such a move also needs `read` on the
  file, and the check runs only after every access decision allows it.

### Upload safety

Each upload is checked before it is written; a refusal answers with a reason
the caller can act on (such as "pdf contains JavaScript") and is audited
with that reason, never the content.

- Images, audio and video must start with their format's signature; a PNG
  named `.jpg` is refused. Nothing else is checked: they carry no script
  where Obsidian shows them. Checked loosely, a short prefix followed by
  anything: bmp (`BM`), mp3 (`ID3` or a frame sync), mov (one of six atom
  names), m4a and mp4 (an `ftyp` box), gif, ogg, flac and webm; such a
  file may hold other content after its prefix.
- svg, html and css must be valid UTF-8, as must any upload type `types`
  maps to a markup or css media type (a bmp mapped to `text/html`), which
  then gets that type's check; an svg must have an `<svg>` root
  element (a scan of the prolog, not an XML parse; a byte order mark is
  skipped; a DOCTYPE passes only as `<!DOCTYPE svg>` or naming a DTD at
  `http(s)://www.w3.org/`, with no internal subset). `read` returns an
  svg as text, never as an image for the client to render.
- svg, html and htm, on every write and as svg parts of Office files, are
  refused, never sanitized, when they hold: a control character other
  than tab, line feed, form feed or carriage return; a script, iframe,
  a DOCTYPE with an internal subset or an `<!ENTITY` or `<!ATTLIST`
  declaration anywhere (it would expand after the check); a script, iframe,
  frame, frameset, object, embed, applet, base, foreignObject, handler or
  portal element (any prefix or case); an xml-stylesheet instruction; an
  `on*` event handler, `action` or `formaction` attribute; `http-equiv`
  naming refresh, or any value but content-type, content-language,
  x-ua-compatible and content-security-policy (so
  `x-dns-prefetch-control` refuses); `attributeName` naming href or an `on*` attribute; an
  attribute value starting with a `javascript:`, `vbscript:`,
  `data:text/html` or `data:application/xhtml` URL (character references
  decoded, controls and white space dropped); or a style attribute or
  element refused as css (a style element holds no markup: its start tag
  may hold no `<`, and no `>` inside a value, and the first `<` after it
  must begin its own end tag, so a comment, CDATA section, processing
  instruction or element inside refuses). A css file is refused for a
  control character other than tab, line feed, form feed or carriage
  return, as markup is: `@charset` or the linking page may name an
  encoding (ISO-2022-JP) whose escapes hide text from the UTF-8 reading.
  css is refused for `expression(`, `behavior:`,
  `-moz-binding`, `javascript:` or `vbscript:`, any case, after escapes
  are undone, with comments kept and removed, white space dropped. The
  check reads every `<` and `=` wherever it stands, comments and quoted
  values included, so text shaped like such markup (` onload=` in prose,
  `<script` in a comment) refuses too; a token inside a quoted value or
  text never hides an attribute after its quote or `<`, an unquoted value
  ends only at ASCII white space or `>` (U+00A0 stays inside), and markup whose
  attribute values take more than four reads of the text refuses; escaped
  markup (`&lt;script&gt;`) passes. Markup that declares an encoding
  other than `utf-8` or `utf8` is refused: a `<meta charset>`, the charset
  of a `http-equiv=content-type` meta, a `<link charset>` (tags in comments
  and values count), or an XML declaration's `encoding`
  (save the file as UTF-8 and declare `utf-8`, or remove the
  declaration). A css file is also refused for an opening `@charset` other
  than UTF-8. Editors that write labels as `foreignObject` (such as
  diagram exports) produce svg that refuses.
- svg, html and css are also refused when a browser would fetch something
  from elsewhere on open: a URL with a scheme or host (`https:`,
  `http:host`, `//`, `\\`, any scheme but inline `data:`) in `src`,
  `srcset`, `poster`, `background`, `data`, `manifest`
  and the like on any element; in an `href` anywhere but an `a` or `area`
  start tag (so a style sheet `link`, an svg `image` or `use` refuse);
  inline `data:` URLs pass by type: `image/*`, `font/*`, `audio/*`,
  `video/*`, `application/font*` and `application/x-font*`, in css and in
  attributes alike. Refused: any other type, a missing type (`data:,x`),
  and any `+xml` subtype but `image/svg+xml`; a `#` fragment, which a
  browser loads as a resource document (`use`, `filter`, `mask`,
  `clip-path`, `fill`; `%23` is no fragment), anywhere in a `data:` URL
  (in css, to the end of its quoted string or `)`; an escaped quote or `)`
  does not end it); any
  `data:` URL on `use`; on a `link` unless its `rel` is icon, shortcut
  icon or apple-touch-icon, whatever the number of `href`s; and after
  `@import`. An anchor's `data:` href is judged as before;
  in a css `url()` or `src()` (anywhere in markup text, as presentation
  attributes such as `fill` take one; the name a style sheet's
  `@namespace` declares before its first `{` apart, never in an
  attribute value), after `@import`, or
  in a css string a reader may take as a URL: one after anything but a
  name, a number, `=` or a comment's start (`@import`, `ltr` and `rtl`
  count), wherever it stands in css and in any attribute value (svg
  presentation attributes such as `mask` and `cursor`, and animation
  values, are css), so a custom property cannot carry one into
  `image-set()` through `var()` or `if()`;
  an `xml:base` attribute; `http-equiv` naming Link. css URLs are read as
  a URL parser reads them (escapes undone, leading controls and spaces
  dropped). Relative references, fragments and the inline `data:` types
  above pass; an anchor's `data:` href is judged as before. An
  external link passes only where every tag up to it ends one
  way: no `<` in a tag and no `>` in a quoted value, else it refuses.
- docx, xlsx, pptx, odt, ods and odp must be strictly structured ZIP files:
  one end record, one disk, no ZIP64, no encryption, stored or deflated
  entries, safe names unique after NFC and full case folding, at most 10,000
  entries, and local entries running from the start to the central
  directory one to one with it, in order, with no gap or overlap and the
  same name, flags, method, CRC and sizes (data descriptors included)
  and the same extra fields (padding and time fields apart), with no
  Unicode Path extra field (a second name some readers prefer).
  They must declare the main part their extension promises; in docx,
  xlsx and pptx `_rels/.rels` must hold exactly one officeDocument
  relationship, naming an existing part declared with that main type, and
  no content type (Default extension or Override part name) or
  relationship id within one part may be declared twice. Every XML part
  must be UTF-8 (by its bytes and any declaration) with only characters
  XML allows and no DOCTYPE (an svg part's follows the svg rule) or ENTITY
  declaration, so an OpenDocument file
  whose manifest names a DTD, as some older writers do, is refused;
  character references are decoded before matching. An attribute the
  check reads (a field's `instr` or `fldCharType`, a relationship's `Id`,
  `Type`, `Target` or `TargetMode`, a content type's `Extension`,
  `PartName` or `ContentType`, an OpenDocument `href`) named twice on one
  element under two prefixes refuses; a namespace declaration is never
  read as one. In docx, xlsx and
  pptx every part needs a declared content type and must be one of: XML
  (by that type or its extension, or a `.vml` drawing declared
  `vmlDrawing`), scanned; a raster image, or an emf, wmf or svg declared
  `image/x-emf`, `image/x-wmf` or `image/svg+xml`, or a wdp or jxr declared
  `image/vnd.ms-photo`, matched by signature (svg by its root, then scanned
  as XML); mp4, m4a, wav or mov under `media/` with its audio or video type
  and signature; an empty `_xmlsignatures/origin.sigs` with its
  digital-signature-origin type (the signature XML is scanned); an xlsx or
  docx under `embeddings/` with its exact type, named by a package
  relationship, checked as an upload of its own one level deep (a package
  inside it refuses); `printerSettings*.bin` under
  `printerSettings/` with its printerSettings type; `.odttf` or `.fntdata`
  under `fonts/` with the obfuscatedFont or `application/x-fontdata`
  type. Every internal relationship target must stay inside the package,
  relative or rooted at it with one `/`; one that names no part is
  allowed, as it loads nothing. A part it names must fit its type:
  printer settings only for printerSettings, fonts only for font types,
  images only for image or thumbnail, anything else only XML. In every
  scanned part an attribute ending in `href` or `src` must stay inside the
  package (an `#id` fragment passes, and in svg a `data:` URI); in VML any
  other value that reads as a URL or network path refuses (CSS `style`
  and namespace declarations apart). Only plain custom XML data under
  `customXml/`, reached by custom XML relationships alone, skips these
  checks. Any element or attribute naming a macro refuses (outside VML, a
  non-empty one), as does a declared macro sheet. A reference with a control character,
  white space at either end, a ":" before its first "/", a scheme, a
  leading `//` or `\`, a backslash or an escape above the root refuses,
  in its text and percent-decoded. Refused: a VBA project at any depth,
  ActiveX controls, macro-enabled content types, Excel 4.0 macro sheets
  (folder, relationship or type), add-ins (web extension parts,
  relationships or types, add-in content types), an attached template,
  a Word mail merge (`w:mailMerge`, whose data source sits in attribute
  values),
  any part under `embeddings/` other than a raster image by extension and
  signature or such an xlsx or docx, an OLE object, altChunk
  (`afChunk`), control or VBA relationship wherever its part sits,
  a relationship to an external target other than a hyperlink (such as a
  remote template), an external hyperlink named by anything but a
  hyperlink element, an external hyperlink (relationship or ODF link) to
  any scheme but http, https or mailto or to a rooted or network path,
  an external hyperlink relationship to a relative path (a fragment
  passes), a PowerPoint hyperlink `action` other than
  `ppaction://hlinkshowjump`, `hlinksldjump`, `noaction`, `customshow` or
  `media` (such as program, ole, macro, hlinkfile or hlinkpres),
  any Word field not on the safe list (simple or complex, codes split
  across runs, any case; tokenized as Word does). Safe: PAGE, NUMPAGES,
  SECTIONPAGES, DATE, TIME, CREATEDATE, SAVEDATE, PRINTDATE, AUTHOR,
  TITLE, SUBJECT, FILENAME without `\p`, REF, PAGEREF, NOTEREF, SEQ, TOC,
  TOA, TC, XE, INDEX, STYLEREF, SYMBOL, EQ, FORMTEXT, FORMCHECKBOX,
  FORMDROPDOWN, IF, COMPARE, `=`, NUMWORDS, NUMCHARS, DOCPROPERTY,
  BIBLIOGRAPHY, CITATION, ADDIN whose payload, decoded (at most three
  passes of XML references, JSON and percent escapes and NFKC, leaving no
  reference), stripped of controls and zero-width characters and of its
  http and https links, holds no `\\` or `//`, no scheme followed by `/` or `\`, and
  no javascript, vbscript, file, data, mhtml, res, its, search-ms or `ms-`
  scheme before `:`, and no other scheme (letter-led, its `:` followed by
  anything but white space, so `mailto:` refuses and `Note: x` passes)
  (Word never loads or runs the payload; only the add-in
  reads it), and HYPERLINK with only its `\l`, `\m`, `\n`, `\o` and `\t` switches
  and an http, https or mailto target, or an empty one with a `\l`
  bookmark. A field (complex or simple) inside another's code before its
  separator passes only in IF, `=` or COMPARE once that name is complete;
  fields nest at most 16 deep. A field's code is text alone in
  `w:instrText` or in `w:delInstrText` (a tracked deletion), never both;
  a field element must be a `w:` one (a document using another prefix or
  the default namespace for WordprocessingML is refused), and `w` must
  name one WordprocessingML namespace throughout a part. Every element
  that is not a `w:` one (a Markup Compatibility branch, an ignorable
  element, a drawing), every content control and every table cell is a
  scope: a field begins and ends inside one, and no mark or code inside
  it reaches a field open outside it. A field's marks lie in the tracked
  changes it begins in (same kind, author and date, nested at most 16
  deep) or in none, and its code and the mark ending its code in the
  tracked-change element its begin lies in, so a field whose code was
  edited with tracking on is refused until the changes are accepted.
  Field and tracked-change elements and the attributes Word reads on them
  must be spelled exactly (`w:instrText`, `w:fldCharType`, `w:author`),
  and a `w:fldCharType` must be exactly `begin`, `separate` or `end`.
  Only a code of white space is an empty field; an empty first token
  refuses. Refused too: an XML part
  over 1,000,000 tags, or that is not one root element whose elements
  nest (a legacy `.vml` part is exempt and may hold no field); external
  workbook links (part, relationship, content type, or a `ddeLink`,
  `oleLink` or `externalBook` element in any part); spreadsheet connections and query tables (part,
  relationship or content type) and OpenDocument cell-range and database
  sources; a formula (xlsx `f`, `formula`, `formula1`, `formula2`,
  `definedName`, `calculatedColumnFormula` or `totalsRowFormula` text;
  `formula`, `condition`, `expression`, `linkedCell`, `listFillRange`,
  `textlink`, `value`, `val` and `fmla*` attributes on any element) holding
  both text and markup, naming another workbook (`[1]Sheet1!A1`,
  `b.xlsx!Total`, or a quoted name before `!` holding `[`, `]`, `\`, `/`,
  `?` or `*` or ending in a workbook or data-file extension; an
  element-only formula element's descendant text is joined and checked,
  and refused once the joined text of a part passes four times its length),
  calling WEBSERVICE, RTD, CALL, REGISTER, REGISTER.ID, DDE,
  IMAGE, HYPERLINK or INDIRECT, any prefix, holding `|` (DDE's `app|topic!item`),
  or a quote followed by `#` (a reference into another document such as
  `'file:///b.ods'#$Sheet1.A1`), string literals apart (a formula holding
  `[`, where a bracketed name may hold a `"` that starts no string, is
  read as written, so a `|` in its strings refuses too); and OpenDocument OLE objects, applets,
  plugins, DDE links, an `href` on anything but a hyperlink that is not a
  relative reference inside the package (a `meta:template` in `meta.xml`
  may also climb above it or be a `file:///` URL with no host), Basic or
  Scripts folders at any depth, event
  listeners, scripts and `vnd.sun.star.script:` links. An OpenDocument
  svg member follows the svg rule and the script check, and so does any
  XML member (`.xml`, `.rdf`) holding an svg start tag (any prefix or
  case), since readers sniff content. Any other member (`.rels` included:
  OpenDocument has no relationship parts) must be empty, the
  `mimetype`, or a PNG, JPEG, GIF, BMP, TIFF, WebP, EMF, WMF or StarView
  metafile by its signature, and so must inline image data
  (`office:binary-data`, canonical base64 once XML white space goes,
  decoded within the budget below); one `META-INF/manifest.xml` declares
  `image/svg+xml` without an `.svg` name refuses. In OOXML, a
  part declared `image/svg+xml` without an `.svg` name refuses, and an
  image, thumbnail or hdphoto relationship may not target an XML part.
  Only a `.rels` part in a `_rels` folder is a relationship part: it must
  declare the relationships type and have a `Relationships` root in the
  OPC relationships namespace; any other `.rels` part is checked by its
  declared type. Every OpenDocument member and every OOXML part read
  inflates within four times the largest upload,
  `min(uploadBytes, fileBytes)`.
- PDF: dictionaries live in the file body or in object streams, so the
  check reads those, including object streams inside object streams up to
  four levels deep; a deeper one refuses. Refused when they name JavaScript, a launch action, a
  go-to action to another file (GoToR, GoToE), a form submit or import
  data action, additional actions (`/AA`), embedded files or attachments,
  rich media or an XFA form, or a `/URI` to `javascript:` (escapes
  decoded, indirect values resolved; a `/URI` value the check cannot read
  refuses); when it is encrypted; or when an
  object or cross-reference stream (by `/Type`, a `/First` or `/W` key, or
  named one by a cross-reference stream; `/N` alone does not count, as ICC
  profiles carry it; `/W` beside `/N`, `/First` or `/Type /ObjStm`
  refuses) cannot be decoded completely: only Flate (at most
  four layers) with no parameters, predictor 1 or a PNG predictor is
  accepted, under the full key names, and an object stream must hold
  exactly `/N` ascending offset pairs before `/First`. Coverage is the
  physical sweep: every byte scanned, every zlib stream inflated, a
  superset of what any revision loads. A name counts wherever it sits,
  inside strings and comments too, as a lenient reader can be steered to
  parse any byte as an object; a title such as `(Paper /JS edition)`
  therefore refuses. Every other stream whose data starts with a zlib
  header is inflated and scanned as far as it decodes, whatever filter it
  declares, except image and font program data (`/Subtype` Image, Type1C,
  CIDFontType0C or OpenType, a `/Length1`-`3` key, or a stream a
  `/FontDescriptor` references, generation included); one that does not
  decode is let through, charged for the output it produced. All
  inflating stays within four times the largest upload. The file must
  have a cross-reference chain from its last `startxref` (classic tables
  or cross-reference streams, through `/Prev` and `/XRefStm`), and a
  linearized file (one naming `/Linearized` anywhere, escapes decoded,
  whatever its header's form) one from its
  first-page section too, where PDF.js starts (past the first `endobj`;
  none in the first 1024 bytes refuses), whose
  in-use entries all resolve to a header of that number and generation
  (at most 10 and 5 digits, as the sweep reads headers), or to the member
  of a decoded object stream at that index, which must be that object
  (readers take the member at the index whatever its number); a file
  with no readable section
  there passes only when every object is defined once and it has no
  object or cross-reference streams. Streams end at a whole `endstream`
  token, and an indirect `/Length` must agree with that framing; on a
  stream the check decodes or inflates, an indirect `/Length` defined
  nowhere, or `/Length` given twice with different values, refuses. Where PDF readers
  may disagree the check refuses: a dictionary followed by `stream` that
  is not claimed by the object enclosing it (whose dictionary must parse),
  a stream with no `endstream` after it or starting inside another
  stream's data, an object header inside another object before its
  `endobj` or stream, and a file the parser cannot check within four
  characters examined per byte read, sliced or inflated, plus a fixed
  allowance per file, each inflate call costing 4 KiB of it and each
  cross-reference row 8 characters, charged before the row is read; rows
  are judged as read, so none is kept. Headers and dictionaries are found by linear scans, never a
  backtracking pattern, so no input slows the check. This is a
  heuristic, not antivirus: a file that passes can still exploit a flawed
  viewer.

## Configuration

One YAML file outside the root, read once at start; any problem refuses
the start and lists every problem found. The server's user must own it,
and group and other must not be able to write it (`chmod 600`). The path
must name the file itself, not a symbolic link, and the file must have
no other link (no hard link elsewhere). Every folder on the way
to it, from `/` to the file's real folder and each folder holding a
symbolic link on the path, must be owned by that user or root and not
writable by group or other; a folder above the file's own may be
writable by others when it is sticky (`/tmp`). Each symbolic link on the
path must be that user's or root's, so system links such as macOS `/var`
still work. A note the server writes for a caller is a file the user
owns, so a link or a folder another user could change could point the
start at one. Never put a configuration inside a folder any server serves, another
instance's vault included: a caller there can write a file that passes
these checks. ACLs are not checked, so keep these folders free of them,
and off a file system that ignores ownership (FAT, a mount without
owners), which reports every folder as the user's own.
The same folder checks apply to the folders of `audit.file` and
`audit.keyFile`, when each is read and when it is created, and to `stateDir`
and every folder above it; each is then opened in the real folder that was
checked. These setups
are refused, since every folder above them must not be writable by group
or other unless sticky: a folder created 0775 under umask 002 (such as
`~/.local/state` on distributions with user-private groups), and a
Kubernetes `emptyDir` or `fsGroup` volume above `stateDir` or the key.
Stock Ubuntu's `/var/log` (`root:syslog` 0775) is refused too, so keep the
audit log out of it (`/var/lib/<name>`, or `StateDirectory=` under systemd);
never `chmod go-w /var/log`, which breaks rsyslog.
Fix the others with `chmod go-w` on that folder, or make it sticky. Fix a
configuration that others could write by replacing it, not by `chmod`
alone: write a new file with mode 600, then `mv` it over the old one. A
write handle opened before the `chmod` stays open and still writes.
Those of the configuration, `--prev-config`, `audit.file`, `audit.keyFile`
and the accepted state file under `stateDir` that a start uses must be
distinct files; two that coincide, by their real location or their device
and inode (another spelling on a case-insensitive volume, the log and key
hard-linked), exit 1 naming both. A second hard link to the configuration
or `--prev-config` is refused first, naming that file. Files that do not
exist yet are refused when their names differ only in letter case or
Unicode form below the nearest existing folder. The
check runs at start; a change between it and the open is not covered. A
path in the configuration must be absolute, and `..` after a folder that
does not exist is refused; the configuration's own filename on the command
line may be relative.
`serve`, `dry-run`, `explain` and `audit` refuse the file otherwise, as
does a start given such a `--prev-config` file, the file checked as
opened; a FIFO is refused as not a regular file. `diff` and
`migrate-config` read without these checks. The
file judged outside the root is the file read: a path that names another
file by the time of the check refuses the start, as does a `--prev-config`
file inside the root.
The configuration, `--prev-config`, `audit.file`, `audit.keyFile` and
`stateDir` count as inside the root when the place the system would open
them, or any folder above it, is the root's own folder (same device and
inode), so another spelling of the root (other letter case on a
case-insensitive mount, a symlink, a bind mount of the whole root) is
refused too. Paths resolve as the system opens them (`link/..` is the
parent of the link's target), and the audit log, key and `stateDir` are
then used at the resolved place. A dangling or looping symlink on the
way, a resolved name that is not UTF-8, or a link that opens another
place than it reads as (`/proc/<pid>/root`) refuses the start. The audit
log and key are never followed through a symlink at their last name.
They, the configuration, `--prev-config` and the accepted state file
refuse a file with more than one link. This check runs once at start: it
misses a folder or file inside the root reached through an outside bind
mount, a change after the start, and a second link on a file system that
reports one link for every file (some network and FUSE file systems). [examples/config.example.yaml](examples/config.example.yaml)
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
  A selector nests at most 32 deep and expands to at most 10,000 tests,
  counting named selectors as written out; a `property` value must be a
  finite number, a string, a boolean or null.
- `path` and `name` are gitignore globs compared after NFC. An allow
  matches a path only as spelled and case-folded both; a limit or deny
  matches any case variant (`ẞ`, `ß` and `ss` included) and ignores
  invisible default-ignorable characters such as U+00AD and U+200B, so it
  covers the spellings a Linux casefold folder (`chattr +F`) opens as the
  same file, with two exceptions there: a glob whose literal meets a
  wildcard (`e*`) misses a spelling that composes across it, when the
  restricted file's own name holds an invisible character or a folding
  letter (`éx.md` for a file named `e\u200B\u0301x.md`); and a `not`
  selector is decided on the spelling asked. Dot folders are judged the
  same way. A limit or deny may not
  use `?` in a glob, since it matches one UTF-16 code unit, half of an
  emoji; write `*`. A `path` glob may hold at most three `**` segments.
- A limit or deny on a `property` or a `tag` also matches a note that
  spells the name, value or tag another way that looks the same: in other
  letter case, another Unicode form or full-width letters, with an invisible
  or control character, another kind of space or hyphen, or spaces at
  either end. Under `not`, such a note stays restricted. It does not match
  other characters that look alike (Cyrillic `а` for Latin `a`, a curly
  apostrophe for a straight one, another sign for `#`, `/` or a comma), ones
  Unicode does not count as invisible, a property inside another property, a
  value with more text around it (such as a link), a date written another
  way, a tag with markup or an entity inside it or text right before its `#`,
  or frontmatter whose first line is not exactly `---`. A person who can
  write notes can use these, so put notes that must stay private in a
  restricted folder.
- A note whose frontmatter exceeds 8 KiB, or holds a line end that only some
  readers know (such as U+2028), has unknown properties and tags:
  every limit or deny over them matches it. So has unknown tags a note with
  one of over 4,096 characters or over 16 places it may end, not all plain
  ASCII, or with over 100,000 other forms of its tags.
- `search` needs `search` and `list` on a file; it matches the content of
  a text file the caller may also `read`, and the name of any other file
  (no `read`, git-crypt ciphertext, an image or PDF).
- A 0.1 `grants` list still loads, converted to rules with a warning; run
  `migrate-config`, which prints it rewritten (the file is not changed). A pattern the rules cannot express exactly
  refuses the start. A converted file has no upload types unless it lists
  `uploadTypes`, and a caller with `move` in two grants may now move
  between them, which the start warns about.
- `http.socketMode` (default `0o600`) may give the socket's group access,
  such as `0o660` for the `cloudflared` group, but no bit for other users:
  a start refuses such a mode, and `diff` and `migrate-config` warn about it.
  Write it with the `0o` prefix: `0660` is read as decimal and refused
  (a document marked `%YAML 1.1` reads it as octal, and it is accepted).
  The socket is created at that mode, in the real folder of `http.socket`,
  and its mode is read back after the bind: a file system that does not
  apply it (some network or FUSE mounts) refuses the start.
  Every folder on its path is judged as the key's (owner the server's user
  or root; not writable by group or other, except a sticky folder above the
  socket's own), so a start refuses a socket folder others may write, such
  as one created under umask 002 (`chmod go-w` it), and a socket directly in
  `/tmp`; a setgid folder such as `2750 <user> cloudflared` passes. The folder
  must exist at load: a tmpfiles.d line creates it before the start (a
  systemd user unit's `RuntimeDirectory=` lands in `/run/user/<uid>`, which
  cloudflared cannot traverse; use it only in a system unit), and a socket inside the vault root is refused.
- `http.socketGroup` names the group the socket must get: a group name,
  looked up with `getent group` (at `/usr/bin/getent` or `/bin/getent`;
  write the gid where neither exists, or for a name outside the grammar: at
  most 32 characters, the first a letter or `_`, then letters, digits,
  `_`, `.` or `-`, with an optional trailing `$`), or a gid as a number. It
  is required when `http.socketMode` gives the group any bit, since the
  start must know which group that is (on Linux, connecting needs write
  permission, so a group write bit is what admits its members); with `0o600` it is optional, and checked
  when set. On Linux, where serving runs, a socket takes its folder's group
  when the folder is setgid, and the server's own group otherwise (a mount
  with `grpid` or `bsdgroups` always gives the folder's, and the start then
  refuses after the bind). ACLs on the socket folder are not checked and
  must not be set: a default ACL can give another group access to the
  socket while its group and mode look right. A start refuses when the
  socket would get another group, naming both, when the name does not resolve,
  and when the key is set with `host` and `port`; it checks again after
  the bind, where the path must still be a socket with that group, and
  removes a socket that got another. `dry-run`,
  `explain` and `audit` refuse alike; `diff` and `migrate-config` warn about
  a missing key. Fix a refusal by making the folder `2750 <user> <group>`,
  or by setting `socketMode: 0o600` and removing `socketGroup`.
- A start refuses an `http.origins` entry with a trailing slash: no `Origin`
  header has one. Removing the slash from an accepted entry counts as adding
  an origin, so it needs `ack`.
- `uploadTypes` narrows the types `create` may write from bytes; see
  Uploads.
- `stateDir` (outside the root, owned and writable only by the server's
  user, every folder above it checked as the configuration's) keeps
  the last accepted configuration; `ack` accepts a change that widens
  access, turns on writes, adds a type, makes a type uploadable, serves
  a type as another media type, raises `bounds.fileBytes`, the upload
  bound (`min(uploadBytes, fileBytes)`), `bounds.responseBytes` or
  `bounds.requestBytes`, adds an `http.origins` entry, or changes the root or Cloudflare
  settings. The first start needs the ack `diff --config <file>` prints.
  After an upgrade from a state recorded without uploads, bounds or
  origins, a start may find widenings against that state; `dry-run`
  prints the ack it needs, and so does the refused start. With neither `stateDir` nor `--prev-config`,
  a start and `dry-run` are refused.

## Security

Report a vulnerability privately; see [SECURITY.md](SECURITY.md). Do not open
a public issue for one.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md).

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
