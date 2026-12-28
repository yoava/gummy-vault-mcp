# Deploy behind Cloudflare Tunnel and Access

Example only: `example.com`, user and group names, and paths are
placeholders. Replace them with your own.

```text
client (Claude, ChatGPT)
  -> https://mcp.example.com/mcp      Cloudflare Access: managed OAuth bearer token
  -> cloudflared tunnel              adds Cf-Access-Jwt-Assertion
  -> unix:/run/gummy-vault-mcp/mcp.sock
  -> gummy-vault-mcp                 validates the assertion, applies the access rules
```

The server has no public listener. Cloudflare Access authenticates the user
at the edge; the server then validates the signed assertion Access adds to
every request and refuses anything else.

On Windows, run every step inside the WSL 2 distro that holds the vault
(README "Platforms"), with systemd on: the server as the systemd user unit
of section 3, and `cloudflared` installed in the distro as its system
service (`sudo cloudflared service install`), not on Windows. Both run only
while the distro runs.

## 1. Server configuration

Only the HTTP, Cloudflare and access parts are shown; see
`examples/config.example.yaml` for every option.

```yaml
http:
  socket: /run/gummy-vault-mcp/mcp.sock
  socketMode: 0o660          # owner and the socket's group only
  socketGroup: cloudflared   # the start refuses unless the socket gets this group
  origins: []                # a request with any Origin header gets 403
cloudflare:
  teamDomain: https://example.cloudflareaccess.com
  audience: <Application Audience (AUD) tag of the Access application>
principals:
  owner:
    issuer: https://example.cloudflareaccess.com
    subject: <the user's Access subject, from the audit log of a refused call>
rules:
  - { id: owner-read, files: { path: ["**"] }, allow: { owner: [list, search, read] } }
stateDir: /home/notes/.local/state/gummy-vault-mcp
```

- `teamDomain` is the issuer and the only host the server calls: it fetches
  `https://example.cloudflareaccess.com/cdn-cgi/access/certs`, refusing
  redirects.
- The MCP endpoint is each path in `http.paths`, `/mcp` by default, matched
  exactly. Every other path answers 404, and `GET` and `DELETE` answer 405.
- Add an origin to `origins` only for a browser-based client that sends an
  `Origin` header.
- The server refuses a TCP `host` that is not a loopback literal unless
  `http.allowNonLoopback` is true. Keep the Unix socket.

The server's user (or root, for a folder) must own the configuration file and its folder, and no
one else may write either. Every folder above them must be owned by that
user or root and not writable by group or other, unless it is sticky
(`/tmp`); keep them free of ACLs. Pass the file's own path, not a
symbolic link. A start refuses it otherwise:

```sh
chmod go-w ~ ~/.config ~/.local ~/.local/state   # umask 002 creates these 0775, which a start refuses
chmod 700 ~/.config/gummy-vault-mcp
chmod 600 ~/.config/gummy-vault-mcp/config.yaml
namei -l ~/.config/gummy-vault-mcp/config.yaml  # owner and mode of every folder on the path
```

Check what would be served before exposing anything (the socket folder of
section 2 must exist first, or dry-run refuses):

Commands below write `gummy-vault-mcp` for `node ~/gummy-vault-mcp/dist/cli.js`.

```sh
gummy-vault-mcp dry-run --config ~/.config/gummy-vault-mcp/config.yaml
```

A start refuses any change that widens the last accepted configuration in
`stateDir`, the first start included, until `ack` holds the hash dry-run
prints (`start would refuse: set ack: "<hash>"`). Review the widenings it
lists, set `ack` to that hash, and run dry-run again; it reports that start
would accept. `gummy-vault-mcp explain --config <file> --as owner --action
read --path <file>` shows which rules decide one call.

### Upgrade from 0.2

0.3 adds start refusals; fix each before restarting:

1. Configuration: `chown` it to the server's user, `chmod 600` it, and pass
   its own path, not a symbolic link. If others could write it, replace it:
   write a new file with mode 600, then `mv` it over the old one. `chmod`
   alone leaves a write handle opened earlier able to write.
2. Folders: `chmod go-w` on every folder above the configuration, `stateDir`
   and `audit.keyFile`, unless sticky (`namei -l <path>` lists them). A
   folder owned by another user (root allowed) is refused.
3. Socket: any `http.socketMode` bit for other users (such as `0o666`)
   refuses the start. Set `socketMode: 0o660`, and make the socket folder
   `2750 <user> cloudflared` (setgid) in the tmpfiles line of section 2, in
   place of `0750` without setgid; then `sudo systemd-tmpfiles --create`.
   Then continue with "Upgrade from 0.3".
4. Vault names: files and folders the new name rules refuse (`:`, a `..`
   prefix, a trailing dot or space, a device name such as `con`, an 8.3
   shape such as `notes~1.md`) no longer appear; rename them.
5. Platform: macOS, native Windows and WSL 1 exit 1; under WSL 2 the vault
   must be on ext4, btrfs or xfs, not `/mnt/c`.
6. Downgrading to 0.2: remove `http.paths`, which 0.2 refuses as unknown.

### Upgrade from 0.4

0.5 adds start and request refusals; each change is in the 0.5.0 section of
[CHANGELOG.md](../../../CHANGELOG.md).

First, while 0.4 still runs: in every `limit` and `deny`, named selectors
included, replace `?` in `path` and `name` globs with `*`, or `\?` for a
literal question mark. Under `not`, `*` restricts less, so check those
rules. A 0.1 `!` exclusion using `?` counts too. Then set the `ack` that 0.4
`dry-run` prints and restart 0.4. After the upgrade 0.5 refuses such a `?`
in the configuration; fixing it then needs the `ack` 0.5 prints.

With git-crypt, a `create` or `edit` of a covered note is refused unless the
hidden temporary file `.gvm-<random>` beside it is covered by the same
filter or ignored. When a pattern goes by name (`*private*`, one file), add
`.gvm-*` to the vault's `.gitignore`. Delete any `.gvm-*` file an earlier
version left in the vault: `find <vault> -name '.gvm-*'`.

Check before restarting: build 0.5 beside the running 0.4 and run its
`dry-run`, which writes nothing and does not bind the socket:

```sh
git clone --branch v0.5.0 https://github.com/yoava/gummy-vault-mcp.git ~/gummy-vault-mcp-0.5
cd ~/gummy-vault-mcp-0.5 && npm ci && npm run build
node ~/gummy-vault-mcp-0.5/dist/cli.js dry-run --config ~/.config/gummy-vault-mcp/config.yaml
```

To see which files stop being served, `diff` (the shell command) the output
of `dry-run`, and of `audit --config <file> --as <principal> --list` for each
principal, between the two builds.

A configuration 0.4 accepted with `stateDir` set needs no new `ack`: `dry-run` prints `start
would accept the access rules`. An edit that widens access needs the `ack`
it prints, such as removing an origin's slash (step 2). To see what an edit
widens, `gummy-vault-mcp diff --config <old> <new>`; take the `ack` from
`dry-run`.

Start refusals; the glob and `socketMode` ones apply to a `--prev-config`
file too:

1. `http.socketMode` written with a leading zero (`0660`, `0400`): write
   `0o660`. A `%YAML 1.1` document may keep octal `0660`.
2. `http.origins` entry with a trailing slash: remove the slash. With
   `stateDir` or `--prev-config`, then set the `ack` `dry-run` prints.
3. A second hard link to the configuration, the `--prev-config` file or
   `<stateDir>/accepted-rules.json`: `find <file> -links +1` prints a file
   that has one. `find <mount point> -xdev -samefile <file>` lists its
   names; remove the others.
4. No `stateDir` and no `--prev-config`: set `stateDir`, then the `ack`
   `dry-run` prints.
5. `audit.file`, `audit.keyFile` and the accepted state file, not created
   yet, with names that differ only in letter case or Unicode form: rename
   one.
6. A `path` or `name` glob that, without its invisible characters (such as
   U+200B), is empty, starts with `!` or `#`, or has a `.` or `..` segment:
   remove those characters.
7. A socket that does not get `http.socketMode` (only `serve` checks this):
   remove the default ACL on the socket folder (`setfacl -k <folder>`), or
   put the socket on a local file system.
8. A rule's `path` glob with more than three `**` segments: write fewer, or
   name the folders, then set the `ack` `dry-run` prints.
9. `bounds.timeMs` over 2147483647: write a smaller value.

Refused at request time, with no start error:

1. A path over 32 segments or 4096 bytes, or a segment over 255 bytes,
   answers "not found"; `list` and `search` skip deeper folders, and a folder
   holding one is not moved or deleted. From the vault root,
   `find . -mindepth 33 -not -path '*/.*'` lists what is too deep. Move it up
   or shorten the names outside the server.
2. A write is refused when the absolute path plus `/.gitattributes` would
   exceed 4095 bytes (`create` and `move`: 4062). Use a shorter path.
3. A name that starts with `.` or is a refused name once its invisible
   characters are dropped is not served: rename it.
4. A `limit` or `deny` now matches more spellings of a name (`ẞ` and `ss`,
   invisible characters): rename the file, or change the rule.
5. A `limit` keeps actions only for a caller it names by `subject` or by the
   exact email in the token: write the principal's `email` exactly as Access
   sends it, or name the `subject` (the audit log records it after `#`).
   `audit --as <principal>` does not show this.
6. Frontmatter over 8 KiB is unknown, so every limit or deny over properties
   or tags matches the note: shorten it.
7. `create`, `edit` and a `move` to another extension refuse svg, html and
   other markup, or css, that declares an encoding other than UTF-8: save it
   as UTF-8 and declare `utf-8`, or remove the declaration.
8. Office uploads are checked more strictly (CHANGELOG "Office uploads"). If
   a field whose code was edited with tracking on is refused, accept the
   changes and upload again.
9. A request pipelined behind a refusal that closes the connection does not
   run: send it again.

Then switch. Several servers that share the installed folder switch
together, so run the checks above on each configuration first:

```sh
cp -p ~/.config/gummy-vault-mcp/config.yaml ~/.config/gummy-vault-mcp/config.yaml.0.4
cp -p <stateDir>/accepted-rules.json <stateDir>/accepted-rules.json.0.4
systemctl --user stop gummy-vault-mcp
mv ~/gummy-vault-mcp ~/gummy-vault-mcp-0.4
mv ~/gummy-vault-mcp-0.5 ~/gummy-vault-mcp
systemctl --user start gummy-vault-mcp
systemctl --user status gummy-vault-mcp
```

To go back to 0.4, stop the server, swap the two folders back, restore both
copied files and start it: an old configuration alone needs an `ack`
wherever it is wider than what 0.5 recorded.

### Upgrade from 0.3

0.4 adds start and write refusals; each migration is in the 0.4.0 section
of [CHANGELOG.md](../../../CHANGELOG.md):

1. Socket folder (CHANGELOG "Socket folder"): it must exist, be owned by the
   server's user or root, and not be writable by group or other; make it
   `2750 <user> cloudflared` (section 2), and keep the socket out of `/tmp`
   and the vault.
2. `http.socketGroup` (CHANGELOG "Socket group"): with a `socketMode` that
   gives the group a bit, set `socketGroup: cloudflared`; the start refuses
   without it, and when the socket would get another group.
3. Distinct files (CHANGELOG "Start refusals", under "Changed
   (breaking)"): the configuration, `--prev-config`, `audit.file`, `audit.keyFile` and the accepted state
   file each need their own path.
4. Audit log: move it out of `/var/log` (stock Ubuntu has it `root:syslog`
   0775; this runbook uses `~/.local/state/gummy-vault-mcp/`), and never
   `chmod go-w /var/log`, which breaks rsyslog. The folders of `audit.file`
   and `audit.keyFile` must exist.
5. git-crypt (CHANGELOG "Writes under git-crypt"): in the vault's repository
   run `git config filter.git-crypt.required true` (a named key:
   `filter.git-crypt-<key>.required`); keep `git` on the server's `PATH`.
6. `.trash/` (CHANGELOG "Moves and deletes out of git-crypt coverage"): add
   `.trash/** filter=git-crypt diff=git-crypt` to the `.gitattributes` at
   the vault root, or `.trash/` to `.gitignore` (the only option with more
   than one git-crypt key).
7. Downgrading to 0.3: 0.3 refuses `http.socketGroup` as an unknown key, so
   remove it first.

Then continue with "Upgrade from 0.4".

### Upgrade from 0.1

1. Back up the configuration file.
2. `gummy-vault-mcp migrate-config --config <file>` rewrites `grants` as
   `principals` and `rules`. A 0.1 file still loads unconverted, with a
   warning per grant; a grant that lacks `list` (or `read` for edit)
   converts narrower, as the warning says.
3. Add `stateDir`, then take the ack from dry-run as above.
4. To allow uploads, add the types and `uploadTypes` from
   `examples/uploads.example.yaml` and raise `bounds.uploadBytes` if needed.

## 2. Socket directory

cloudflared must be able to connect to the socket and nothing else should.
Create the group first, `sudo groupadd --system cloudflared`, or name an
existing group in its place (here and in `http.socketGroup`).
Create the directory at boot, owned by the server's user with the
cloudflared group and setgid, so the socket takes that group, in
`/etc/tmpfiles.d/gummy-vault-mcp.conf`:

```text
d /run/gummy-vault-mcp 2750 notes cloudflared -
```

Then `sudo systemd-tmpfiles --create`; tmpfiles creates the folder at boot, before the unit starts, and the start refuses a socket folder that does not exist (`http.socket: folder <path> does not exist`). The server replaces the socket file at
start only if it is a socket nobody is listening on, and creates it at
`http.socketMode`, in the real folder of `http.socket`. The start judges
every folder on the socket's path as it does the key's: owned by the user or
root, not writable by group or other (a sticky folder above the socket's
own may be). It refuses a socket folder others may write, such as one
created under umask 002 (`chmod go-w` it), and a socket directly in `/tmp`;
the `2750` folder above passes. A mode with any bit for other users (such as `0o666`)
refuses the start; give cloudflared access through the group, as `0o660`
does. `http.socketGroup` is required with such a mode: the start refuses
unless the socket gets exactly that group, which is the folder's group under
the setgid `2750` folder above and the server's own group in a folder that
is not setgid. A refusal names the group expected and the group found; fix
the tmpfiles line, not the socket. Set no ACL on the socket folder
(`setfacl`): the start does not check ACLs, and a default ACL can give
another group access to the socket.

## 3. systemd user unit

`~/.config/systemd/user/gummy-vault-mcp.service`:

```ini
[Unit]
Description=Gummy Vault MCP
After=network-online.target

[Service]
ExecStart=/usr/bin/node %h/gummy-vault-mcp/dist/cli.js serve --config %h/.config/gummy-vault-mcp/config.yaml
Restart=on-failure
NoNewPrivileges=yes
UMask=0077

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now gummy-vault-mcp
sudo loginctl enable-linger "$USER"   # keep it running after logout
journalctl --user -u gummy-vault-mcp -f
```

`ExecStart` names the absolute path of the Node 26.15.0 binary (`command -v
node`); change `/usr/bin/node` if it lives elsewhere. With mise, use the
`global` link, which survives upgrades, not a versioned install path:
`%h/.local/share/mise/installs/node/global/bin/node`. It follows the global
Node version, so keep that at 26.15.0 and restart the unit after changing it.

Keep the audit log and key file under `~/.local/state/gummy-vault-mcp/`,
outside the vault root.

Do not add `PrivateTmp`, `PrivateUsers`, `ProtectSystem`, `ProtectHome`,
`ProtectKernelTunables` or `ReadOnlyPaths` to this user unit. For these,
systemd gives a user unit of anyone but root a user namespace that maps only
that user, so `/home` shows as owned by `nobody` and the server refuses to
start: it cannot tell root's folder from a stranger's. Options that need no
such namespace, like `NoNewPrivileges`, are fine. Do not `chown` `/home`.

## 4. Tunnel

In the cloudflared configuration (`/etc/cloudflared/config.yml` for the
system service):

```yaml
tunnel: <tunnel id>
credentials-file: /etc/cloudflared/<tunnel id>.json
ingress:
  - hostname: mcp.example.com
    service: unix:/run/gummy-vault-mcp/mcp.sock
  - service: http_status:404
```

Route DNS with `cloudflared tunnel route dns <tunnel> mcp.example.com` and
add the cloudflared service user to the `cloudflared` group named above.

To serve several vaults under one hostname, run one server per vault, give
each its own socket (in its own folder with its own tmpfiles line, as in
section 2) and `http.paths` (such as `[/notes/mcp]`), and route by
path. cloudflared takes the first matching rule and passes the path on
after Cloudflare's URL normalization, which collapses adjacent slashes
(`/notes//mcp` arrives as `/notes/mcp`). Keep paths out of `/cdn-cgi/`,
which Cloudflare's edge answers itself:

```yaml
ingress:
  - hostname: mcp.example.com
    path: ^/notes/mcp$
    service: unix:/run/gummy-vault-mcp-notes/mcp.sock
  - hostname: mcp.example.com
    service: unix:/run/gummy-vault-mcp/mcp.sock
  - service: http_status:404
```

One Access application covers every path on the hostname, so each server
uses its audience, and its policy admits the same people to every vault;
each vault's own `rules` decide what they may do there. A caller the
fallback vault grants but another vault does not can tell an unknown
path (404) from that vault's path (403).

## 5. Access application

In Zero Trust, Access controls, Applications, add a **self-hosted**
application:

- Domain: `mcp.example.com` (the whole host, so `/mcp` and the discovery
  paths share one application).
- Policy: Allow, include only the people who may use the vault (for example
  their emails). No Bypass or Service Auth rule on this host.
- Advanced settings: turn on **Managed OAuth**. Under dynamic client
  registration, list the redirect URIs of the clients you use in
  `allowed_uris`; get each URI from the client's own documentation. Keep the
  access token lifetime short (the default 15 minutes is fine).
- Copy the application's **Audience (AUD) tag** into `cloudflare.audience`.

What the edge leaves open: with Managed OAuth on, Access serves the OAuth
discovery documents (`/.well-known/oauth-authorization-server` and the RFC
9728 protected resource metadata under `/.well-known/`) and its own
authorization, token and registration endpoints without a token, so clients
can sign in. Every other request to `mcp.example.com`, `/mcp` included,
needs a valid bearer token; without one Access answers 401 with a
`WWW-Authenticate` challenge pointing at the discovery metadata. Access
answers the open endpoints itself; a request that reaches the server without
an assertion still gets 401.

Verify before connecting a client:

```sh
curl -si -X POST https://mcp.example.com/mcp | head -n 20
# expect 401 and a WWW-Authenticate header; its resource_metadata URL
curl -s <resource_metadata URL from that header>
# expect JSON whose "resource" is https://mcp.example.com/mcp (R24)
```

## 6. Connect a client

Gummy Vault MCP works with Claude and ChatGPT. It is an unofficial project,
not affiliated with or endorsed by Anthropic, OpenAI, Cloudflare or Obsidian.

- **Claude:** Settings, Connectors, add a custom connector with the URL
  `https://mcp.example.com/mcp`, then Connect and sign in through Access.
- **ChatGPT:** enable developer mode, add a connector (MCP server) with the
  URL `https://mcp.example.com/mcp` and OAuth authentication, then sign in
  through Access.

The first call from a new user is refused with `forbidden` until a
principal names that user's issuer and subject and a rule allows it. The
audit log records the refused identity, so the operator can add both, set
the new ack and restart.

## 7. Troubleshooting

| Symptom | Audit `reason` | Fix |
| --- | --- | --- |
| no start: "has an owner this process cannot see", or "folder /home on its path is not owned by the server's user or root", under systemd | none | remove the options section 3 names from the user unit |
| 401 from the origin | `bad-audience` | `cloudflare.audience` must equal the application's AUD tag |
| 401 from the origin | `bad-issuer` | `cloudflare.teamDomain` must be exactly `https://<team>.cloudflareaccess.com` |
| 401 from the origin | `missing-assertion` | the request bypassed Access; check the tunnel hostname and policy |
| 401 from the origin | `keys-unavailable` | the host cannot reach the team's certs URL |
| 401 from the origin | `not-yet-valid` | the host's clock is behind; synchronize it (NTP) |
| 403 | `bad-origin` | the client sent an `Origin` header; add it to `http.origins` if trusted |
| 404 | `unknown-path` | point the client at a path in `http.paths` |
| 405 | `bad-method` | the server serves only POST |
| 413 | `over-limit` | the body is over `bounds.requestBytes`; raise it or send less |
| 400, 406, 415, a JSON-RPC error or 202 | `bad-request` | the client's message or headers are not what MCP allows; update the client |
| tool error | `unknown-tool` | the tool does not exist, or writes are off |
