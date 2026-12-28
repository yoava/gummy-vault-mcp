import { execFileSync } from "node:child_process";
import { closeSync, constants as fsConstants, openSync } from "node:fs";
import { access, chmod, link, lstat, mkdir, mkdtemp, realpath, rename, rm, rmdir, stat, symlink, unlink, writeFile } from "node:fs/promises";
import type { Stats } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ConfigError,
  DEFAULT_BOUNDS,
  DEFAULT_TYPES,
  type DescriptorStat,
  descriptorStat,
  type FolderStat,
  loadConfig,
  mcpPathsProblem,
  openConfig,
  parseConfig,
  placementProblem,
  readConfigResolved,
  statIdentity,
} from "./config.js";
import { SOCKET_GROUP_REQUIRED, SOCKET_GROUP_WITHOUT_SOCKET, type SocketHost } from "../http/listen.js";
import type { GroupLookup } from "../http/socket-group.js";
import { hostRootType } from "../fs/root-type.js";
import { EXT4, V9FS, wsl2RootType } from "../fs/testing.js";
import { facts } from "../policy/testing.js";
import { openFileAudit } from "../audit/file-audit.js";
import { ACCEPTED_FILE, acceptedOf, writeAccepted } from "./accepted.js";
import { CONVERTED_WARNING } from "./migrate.js";

/** Writes a fixture only its owner may write: the umask may leave a file group-writable, which a load refuses (TASK-006 AC-4). */
const writePrivate = (path: string, data: string | Uint8Array): Promise<void> => writeFile(path, data, { mode: 0o600 });

/** The refusal of a folder on the configuration path, above its own folder, that others may write. */
const ANCESTOR_EXPOSED = "is writable by group or other without the sticky bit; remove that access (chmod go-w) or move the file";

/** A socket in a folder every host has: the home folder, owned by the user and closed to others. */
const SOCKET = join(homedir(), "mcp.sock");

const minimal = `
root: /srv/vault
audit:
  file: /var/lib/gummy/audit.jsonl
  keyFile: /etc/gummy/audit.key
http:
  socket: ${SOCKET}
cloudflare:
  teamDomain: https://example.cloudflareaccess.com
  audience: example-audience
grants:
  - issuer: https://example.cloudflareaccess.com
    subject: user@example.com
    tools: [list, search, read]
    paths: ["**"]
`;

/** The same file in the access rules format (ADR-003). */
const rulesMinimal = minimal.replace(
  /grants:[\s\S]*$/u,
  `principals:
  user: { issuer: https://example.cloudflareaccess.com, subject: user@example.com }
rules:
  - { id: user-all, files: { path: ["**"] }, allow: { user: [list, search, read] } }
`,
);

describe("ADR-003 codex F26: a 0.1 configuration keeps uploads off", () => {
  it("ADR-003 codex F26 (PRD-001.R30, R65): 0.1 grants without uploadTypes load with no upload type; rules or an explicit list keep theirs", () => {
    expect(parseConfig(minimal).uploadTypes).toEqual([]);
    expect(parseConfig(minimal.replace("grants:", "uploadTypes: [png]\ngrants:")).uploadTypes).toEqual(["png"]);
    expect(parseConfig(rulesMinimal).uploadTypes).toBeUndefined();
  });
});

const ISSUER = "https://example.cloudflareaccess.com";
const user = { issuer: ISSUER, subject: "user@example.com" };
const note = facts("notes/a.md");

function problemsOf(text: string): readonly string[] {
  try {
    parseConfig(text);
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
  throw new Error("configuration was accepted");
}

describe("configuration", () => {
  it("PRD-001.R47: loads a minimal YAML file with default bounds and types", () => {
    const config = parseConfig(minimal);
    expect(config.bounds).toEqual(DEFAULT_BOUNDS);
    expect(config.types).toEqual(DEFAULT_TYPES);
    expect(config.http).toEqual({ socket: SOCKET, socketMode: 0o600, allowNonLoopback: false, origins: [], paths: ["/mcp"] });
    expect(config.accessSource.rules).toHaveLength(1);
    expect(config.include).toEqual([]);
  });

  it("PRD-001.R22: serves MCP at each configured http path", () => {
    const config = parseConfig(minimal.replace(`  socket: ${SOCKET}\n`, `  socket: ${SOCKET}\n  paths: [/mcp, /vault-a/mcp]\n`));
    expect(config.http.paths).toEqual(["/mcp", "/vault-a/mcp"]);
  });

  it.each([
    ["no leading slash", "[mcp]"],
    ["a dot segment", "[/a/../mcp]"],
    ["an empty segment", "[/a//mcp]"],
    ["a trailing slash", "[/mcp/]"],
    ["a query", "[/mcp?x]"],
    ["an encoded byte", "[/m%63p]"],
    ["no path", "[]"],
    ["a duplicate", "[/mcp, /mcp]"],
    ["over 256 characters", `[/${"a".repeat(256)}]`],
  ])("PRD-001.R22: refuses an http path with %s", (_name, paths) => {
    const problems = problemsOf(minimal.replace(`  socket: ${SOCKET}\n`, `  socket: ${SOCKET}\n  paths: ${paths}\n`));
    expect(problems.join("\n")).toMatch(/http\.paths/u);
  });

  it("PRD-001.R22: the start check quotes a refused http path, so a control character in it cannot split the line", () => {
    const problem = mcpPathsProblem(["/mcp\n/x\u001b[2J"]) ?? "";
    expect(problem).toBe('"/mcp\\n/x\\u001b[2J": must be a path such as /mcp: segments of letters, digits, \'.\', \'_\', \'~\' or \'-\'');
    expect(Array.from({ length: problem.length }, (_, i) => problem.charCodeAt(i)).filter((code) => code < 0x20)).toEqual([]);
  });

  it("PRD-001.R22: the start check also escapes DEL, C1 controls, line separators and bidirectional controls in a refused http path", () => {
    const problem = mcpPathsProblem(["/a\u0085b\u009b2J\u2028\u2029\u202e\u2066\u061c\u007f"]) ?? "";
    expect(problem.split(":")[0]).toBe('"/a\\u0085b\\u009b2J\\u2028\\u2029\\u202e\\u2066\\u061c\\u007f"');
    expect(problem).not.toMatch(/[\u007f-\u009f\u2028\u2029\p{Bidi_Control}]/u);
  });

  it("PRD-001.R22: an http path of exactly 256 characters is accepted", () => {
    const path = `/${"a".repeat(255)}`;
    expect(path).toHaveLength(256);
    const config = parseConfig(minimal.replace(`  socket: ${SOCKET}\n`, `  socket: ${SOCKET}\n  paths: [${path}]\n`));
    expect(config.http.paths).toEqual([path]);
  });

  it("PRD-001.R52: every bound is configurable", () => {
    const config = parseConfig(`${minimal}bounds:\n  fileBytes: 10\n  timeMs: 5\n`);
    expect(config.bounds).toEqual({ ...DEFAULT_BOUNDS, fileBytes: 10, timeMs: 5 });
    expect(parseConfig(`${minimal}bounds:\n  timeMs: 2147483647\n`).bounds.timeMs).toBe(2147483647);
  });

  it("PRD-001.R3: types replace the default allowlist", () => {
    expect(parseConfig(`${minimal}types:\n  md: text/markdown\n`).types).toEqual({ md: "text/markdown" });
  });

  it.each([
    ["an unknown top-level key", `${minimal}extra: 1\n`, "extra: unknown key"],
    ["an unknown nested key", `${minimal}bounds:\n  fileByte: 1\n`, "bounds.fileByte: unknown key"],
    ["a zero bound", `${minimal}bounds:\n  fileBytes: 0\n`, "bounds.fileBytes"],
    ["TASK-041 (PRD-001.R52): a time limit past the longest timer", `${minimal}bounds:\n  timeMs: 2147483648\n`, "bounds.timeMs: must be an integer from 1 to 2147483647"],
    ["a string bound", `${minimal}bounds:\n  fileBytes: "1"\n`, "bounds.fileBytes"],
    ["a relative root", minimal.replace("/srv/vault", "vault"), "root: must be an absolute path"],
    ["a dotted extension", `${minimal}types:\n  .md: text/markdown\n`, "types..md"],
    ["a bad media type", `${minimal}types:\n  md: markdown\n`, "types.md"],
    ["an include pattern (P2)", `${minimal}include: ["notes/**"]\n`, "include: not supported"],
    ["a tag rule (P2)", `${minimal}tags: [private]\n`, "tags: not supported"],
    ["a grant exclusion the matcher would read as a comment", minimal.replace('paths: ["**"]', 'paths: ["**", "!#private/"]'), "grants[0].paths[1]: must not start with"],
    ["a mixed-case bracket range, which case folding would change", minimal.replace('paths: ["**"]', 'paths: ["**", "!Priv[A-z]te/"]'), 'grants[0].paths[1]: must not use a "[" character class'],
    ["an unknown tool", minimal.replace("[list, search, read]", "[write]"), "grants[0].tools[0]"],
    ["a team domain with a path", minimal.replace("cloudflareaccess.com\n  audience", "cloudflareaccess.com/x\n  audience"), "cloudflare.teamDomain"],
    ["no listener", minimal.replace(`  socket: ${SOCKET}\n`, "  origins: []\n"), "http: set socket, or host and port"],
    ["a non-loopback host", minimal.replace(`  socket: ${SOCKET}\n`, "  host: 0.0.0.0\n  port: 8080\n"), "http.host is not a loopback address"],
    ["a socket and a port", minimal.replace(`  socket: ${SOCKET}\n`, `  socket: ${SOCKET}\n  host: 127.0.0.1\n  port: 8080\n`), "not both"],
    ["a port without a host", minimal.replace(`  socket: ${SOCKET}\n`, "  port: 8080\n"), "http: set socket, or host and port"],
    ["localhost by name", minimal.replace(`  socket: ${SOCKET}\n`, "  host: localhost\n  port: 8080\n"), "http.host is not a loopback address"],
    ["a duplicate key", `${minimal}root: /other\n`, "yaml:"],
    ["an alias", `${minimal}tags: &a []\nexclude: *a\n`, "yaml:"],
    ["invalid YAML", "root: [", "yaml:"],
    ["a non-mapping document", "- a\n", ": must be a mapping"],
  ])("PRD-001.R9: refuses %s", (_name, text, expected) => {
    expect(problemsOf(text).join("\n")).toContain(expected);
  });

  it("PRD-001.R9: refuses a file missing a required section", () => {
    expect(problemsOf("root: /srv/vault\n").join("\n")).toContain("audit: must be a mapping");
  });

  it("PRD-001.R9: accepts a non-loopback host only with allowNonLoopback", () => {
    const text = minimal.replace(`  socket: ${SOCKET}\n`, "  host: 0.0.0.0\n  port: 8080\n  allowNonLoopback: true\n");
    expect(parseConfig(text).http).toMatchObject({ host: "0.0.0.0", port: 8080, allowNonLoopback: true });
  });
});

describe("configuration file", () => {
  let base: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "config-")));
    await mkdir(join(base, "vault"));
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it("PRD-001.R47: realpaths the root at load", async () => {
    const path = join(base, "config.yaml");
    await writePrivate(path, minimal.replace("/srv/vault", join(base, "vault", "..", "vault")));
    expect((await loadConfig(path)).root).toBe(join(base, "vault"));
  });

  it("PRD-001.R19: refuses an audit log or key inside the root, also through a symlinked folder", async () => {
    const path = join(base, "config.yaml");
    const vault = join(base, "vault");
    await symlink(vault, join(base, "alias"));
    await writePrivate(
      path,
      minimal
        .replace("/srv/vault", vault)
        .replace("/var/lib/gummy/audit.jsonl", join(vault, "audit.md"))
        .replace("/etc/gummy/audit.key", join(base, "alias", "audit.key")),
    );
    const problems = await loadConfig(path).then(
      () => [],
      (error: unknown) => (error instanceof ConfigError ? error.problems : []),
    );
    expect(problems).toEqual(["audit.file: must be outside root", "audit.keyFile: must be outside root"]);
    const { audit } = parseConfig(minimal);
    await writePrivate(path, minimal.replace("/srv/vault", vault).replace(audit.keyFile, audit.file));
    await expect(loadConfig(path)).rejects.toThrow("audit.keyFile: must differ from audit.file");
  });

  it("TASK-005 AC-3 (PRD-001.R9): under WSL 2 a root off the allowlist is a root: error naming its type, checked on the resolved root", async () => {
    const path = join(base, "config.yaml");
    const vault = join(base, "vault");
    await symlink(vault, join(base, "alias"));
    await writePrivate(
      path,
      minimal
        .replace("/srv/vault", join(base, "alias"))
        .replace(/^ {2}file: \S+$/mu, `  file: ${join(base, "audit.jsonl")}`)
        .replace(/^ {2}keyFile: \S+$/mu, `  keyFile: ${join(base, "audit.key")}`),
    );
    const refused = wsl2RootType([V9FS]);
    const problems = await loadConfig(path, statIdentity, refused.rootType).then(
      () => [],
      (error: unknown) => (error instanceof ConfigError ? error.problems : []),
    );
    expect(problems).toEqual([
      `root: filesystem type 0x1021997 is not supported under WSL; keep the vault in the distro's own ext4, btrfs or xfs filesystem (README "Platforms")`,
    ]);
    expect(refused.calls).toEqual([{ path: vault }]);
    await expect(access(join(base, "audit.jsonl"))).rejects.toThrow();
    await expect(access(join(base, "audit.key"))).rejects.toThrow();
    expect((await loadConfig(path, statIdentity, wsl2RootType([EXT4]).rootType)).root).toBe(vault);
    // TASK-047 AC-2: a lookup that fails refuses the load too.
    const unreadable = (): Promise<never> => Promise.reject(new Error("EIO: i/o error, statfs"));
    await expect(loadConfig(path, statIdentity, unreadable)).rejects.toThrow("EIO");
  });

  it("PRD-001.R9: refuses a missing root, a missing file and invalid UTF-8", async () => {
    const path = join(base, "config.yaml");
    await writePrivate(path, minimal.replace("/srv/vault", join(base, "absent")));
    await expect(loadConfig(path)).rejects.toThrow("root: must be an existing folder");
    await expect(loadConfig(join(base, "none.yaml"))).rejects.toThrow(ConfigError);
    await writePrivate(path, new Uint8Array([0xff, 0x0a]));
    await expect(loadConfig(path)).rejects.toThrow("not readable UTF-8");
  });

  it("PRD-001.R9: a failed descriptor stat is a file-system error, not invalid UTF-8", async () => {
    const path = join(base, "config.yaml");
    await writePrivate(path, minimal);
    const failing: DescriptorStat = () => Promise.reject(Object.assign(new Error("stat failed"), { code: "EIO" }));
    const problems = await loadConfig(path, statIdentity, hostRootType, failing).then(
      () => [],
      (error: unknown) => (error instanceof ConfigError ? error.problems : []),
    );
    expect(problems).toEqual([`${path}: cannot be read (EIO)`]);
  });
});

describe("example configuration", () => {
  it("PRD-001.R47: the shipped example loads and documents every option", async () => {
    const { readFile } = await import("node:fs/promises");
    const text = await readFile(new URL("../../examples/config.example.yaml", import.meta.url), "utf8");
    const config = parseConfig(text);
    expect(config.bounds).toEqual(DEFAULT_BOUNDS);
    expect(config.types).toEqual(DEFAULT_TYPES);
    expect(Object.hasOwn(config, "grants")).toBe(false);
    expect(config.warnings).toEqual([]);
    for (const key of ["include", "exclude", "frontmatter", "tags", "socketMode", "socketGroup", "host", "port", "allowNonLoopback", "origins", "keyFile", "teamDomain", "audience", "principals", "roles", "selectors", "rules", "issuer", "subject", "email", "stateDir", "ack", "uploadTypes", ...Object.keys(DEFAULT_BOUNDS)]) {
      expect(text).toContain(`${key}:`);
    }
  });
});

describe("PRD-001.R65 upload configuration", () => {
  it("PRD-001.R65: uploads default to 2 MiB within a 3 MiB request, which a maximal upload's base64 fits", () => {
    expect(DEFAULT_BOUNDS.uploadBytes).toBe(2 * 1024 * 1024);
    expect(DEFAULT_BOUNDS.requestBytes).toBeGreaterThan(Math.ceil(DEFAULT_BOUNDS.uploadBytes / 3) * 4 + 64 * 1024);
    expect(DEFAULT_BOUNDS.requestBytes).toBeLessThanOrEqual(DEFAULT_BOUNDS.fileBytes);
    expect(parseConfig(`${minimal}bounds:\n  uploadBytes: 10\n`).bounds.uploadBytes).toBe(10);
  });

  it("PRD-001.R65: uploadTypes is absent by default and may only name allowlisted types mapped in types", () => {
    // A 0.1 file (`minimal`) defaults to none instead; see codex F26.
    expect(Object.hasOwn(parseConfig(rulesMinimal), "uploadTypes")).toBe(false);
    expect(parseConfig(`${minimal}uploadTypes: [png, pdf]\n`).uploadTypes).toEqual(["png", "pdf"]);
    expect(parseConfig(`${minimal}uploadTypes: []\n`).uploadTypes).toEqual([]);
    expect(problemsOf(`${minimal}uploadTypes: png\n`)).toEqual(["uploadTypes: must be a list"]);
    expect(problemsOf(`${minimal}uploadTypes: [js, mp4, foo]\n`)).toEqual([
      "uploadTypes[0]: is never uploadable: it can run or carry other files",
      "uploadTypes[1]: must also be listed in types",
      "uploadTypes[2]: is not an uploadable type",
    ]);
    expect(problemsOf(`${minimal}types:\n  docx: application/zip\nuploadTypes: [docx]\n`)).toEqual([
      "uploadTypes[0]: must be mapped in types to application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ]);
  });

  it("PRD-001.R65: the uploads example loads, with svg and html opt-in and agents creating in attachments/ only", async () => {
    const { readFile } = await import("node:fs/promises");
    const text = await readFile(new URL("../../examples/uploads.example.yaml", import.meta.url), "utf8");
    const config = parseConfig(text);
    expect(config.writes).toBe(true);
    expect(config.types).toMatchObject({ svg: "image/svg+xml", html: "text/html", css: "text/css" });
    expect(config.uploadTypes).toContain("docx");
    expect(config.warnings).toEqual([]);
  });
});

describe("PRD-001.R33 and R60 write configuration", () => {
  it("PRD-001.R33: writes are off unless set to true", () => {
    expect(parseConfig(minimal).writes).toBe(false);
    expect(parseConfig(`${minimal}writes: true\n`).writes).toBe(true);
    expect(problemsOf(`${minimal}writes: "yes"\n`)).toEqual(["writes: must be true or false"]);
  });

  it("PRD-001.R60: accepts every action, *, and an email grant", () => {
    const config = parseConfig(
      minimal.replace("tools: [list, search, read]", 'tools: [list, search, read, create, edit, move, delete, "*"]') +
        `  - issuer: https://example.cloudflareaccess.com
    email: user@example.com
    tools: [read]
    paths: ["**"]
`,
    );
    for (const action of ["list", "search", "read", "create", "edit", "move", "delete"] as const) {
      expect(config.access.decide(user, action, note).allowed).toBe(true);
    }
    const byEmail = { issuer: ISSUER, subject: "opaque", email: "user@example.com" };
    expect(config.access.decide(byEmail, "read", note).allowed).toBe(true);
    expect(config.access.decide(byEmail, "list", note).allowed).toBe(false);
  });

  it("PRD-001.R60: a grant names exactly one of subject or email, and only known actions", () => {
    expect(problemsOf(minimal.replace("    subject: user@example.com\n", ""))).toEqual([
      "grants[0]: must name exactly one of subject or email",
    ]);
    expect(problemsOf(minimal.replace("    subject: user@example.com\n", "    subject: a\n    email: a@example.com\n"))).toEqual([
      "grants[0]: must name exactly one of subject or email",
    ]);
    expect(problemsOf(minimal.replace("tools: [list, search, read]", "tools: [write]"))[0]).toMatch(
      /^grants\[0\]\.tools\[0\]: must be one of list, search, read, create, edit, move, delete, \*$/u,
    );
  });
});

describe("ADR-003 access rules configuration", () => {
  it("AC-1: loads access rules, compiled and as plain data, with no grants", () => {
    const config = parseConfig(rulesMinimal);
    expect(Object.hasOwn(config, "grants")).toBe(false);
    expect(config.warnings).toEqual([]);
    expect(config.usesGitCrypt).toBe(false);
    expect(config.accessSource).toEqual({
      principals: { user },
      roles: {},
      selectors: {},
      rules: [{ id: "user-all", files: { path: ["**"] }, allow: { user: ["list", "search", "read"] } }],
    });
    expect(config.access.known(user)).toBe(true);
    expect(config.access.decide(user, "read", note)).toEqual({ allowed: true, rules: ["user-all"] });
    expect(config.access.decide(user, "edit", note).allowed).toBe(false);
  });

  it("AC-12 and AC-15: a 0.1 grant file loads converted, with a warning naming migrate-config", () => {
    const config = parseConfig(minimal);
    expect(config.warnings).toEqual([CONVERTED_WARNING]);
    expect(Object.hasOwn(config, "grants")).toBe(false);
    expect(config.accessSource.rules).toEqual([
      { id: "grant-0", files: { path: ["**"] }, allow: { "principal-0": ["list", "search", "read"] } },
    ]);
    expect(config.access.known(user)).toBe(true);
    expect(config.access.decide(user, "read", note).allowed).toBe(true);
    expect(config.access.decide(user, "edit", note).allowed).toBe(false);
  });

  it("R30: a file with neither grants nor rules gives no caller access, without a warning", () => {
    const config = parseConfig(minimal.replace(/grants:[\s\S]*$/u, ""));
    expect(config.warnings).toEqual([]);
    expect(config.access.known(user)).toBe(false);
  });

  it("R30: refuses a 0.1 pattern the rules cannot express exactly", () => {
    expect(problemsOf(minimal.replace('paths: ["**"]', 'paths: ["**", "!cafe\u0301/"]'))[0]).toMatch(
      /^grants\[0\]\.paths\[1\]: .* is not in Unicode NFC/u,
    );
  });

  it("R30: refuses grants combined with access rules", () => {
    const text = `${minimal}principals:\n  other: { issuer: ${ISSUER}, subject: other }\n`;
    expect(problemsOf(text)).toEqual(["grants: cannot be combined with principals; use access rules only"]);
  });

  it("AC-6: reports every rule problem together with the other configuration problems", () => {
    const text = `${rulesMinimal.replace("allow: { user: [list, search, read] }", "allow: { nobody: [list] }")}  - { id: tagged, files: { tag: [private] }, allow: { user: [read] } }
bounds:
  fileBytes: 0
`;
    const problems = problemsOf(text);
    expect(problems).toContain("bounds.fileBytes: must be an integer from 1 to 9007199254740991");
    expect(problems.some((p) => p.startsWith("rules[0].allow.nobody: unknown principal or role"))).toBe(true);
    expect(problems.some((p) => p.startsWith("rules[1].files: an allow may use only path, name and extension"))).toBe(true);
  });

  it("AC-15: carries the rules' overlap warning and gitCrypt use", () => {
    const config = parseConfig(`${rulesMinimal}  - { id: crypt, files: { gitCrypt: true }, limit: { user: [list], everyone: [list, read] } }
roles:
  everyone: [user]
`);
    expect(config.usesGitCrypt).toBe(true);
    expect(config.warnings).toHaveLength(1);
    expect(config.warnings[0]).toContain('limit "crypt": principal "user" matches 2 entries');
  });

  it("R64: accepts an absolute stateDir and an ack, refusing a relative or empty one", () => {
    const config = parseConfig(`${rulesMinimal}stateDir: /var/lib/gummy\nack: abc123\n`);
    expect(config.stateDir).toBe("/var/lib/gummy");
    expect(config.ack).toBe("abc123");
    expect(parseConfig(rulesMinimal)).not.toHaveProperty("stateDir");
    expect(problemsOf(`${rulesMinimal}stateDir: state\nack: ""\n`)).toEqual([
      "stateDir: must be an absolute path",
      "ack: must be a non-empty string",
    ]);
  });
});

describe("ADR-003 stateDir location", () => {
  let base: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "config-")));
    await mkdir(join(base, "vault"));
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it("R64: refuses a stateDir inside the root, also through a symlink, and accepts one outside", async () => {
    const path = join(base, "config.yaml");
    const vault = join(base, "vault");
    await symlink(vault, join(base, "alias"));
    const text = (stateDir: string): string => `${rulesMinimal.replace("/srv/vault", vault)}stateDir: ${stateDir}\n`;
    for (const stateDir of [join(vault, "state"), join(base, "alias"), join(base, "alias", "state"), join(base, "alias", "a", "b")]) {
      await writePrivate(path, text(stateDir));
      await expect(loadConfig(path)).rejects.toThrow("stateDir: must be outside root");
    }
    await writePrivate(path, text(join(base, "state")));
    expect((await loadConfig(path)).stateDir).toBe(join(base, "state"));
  });
});

describe("ADR-003 codex F2: the configuration file lies outside the vault", () => {
  let base: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "config-")));
    // 0755 under any umask: the configuration's folder may not be group-writable (TASK-006 AC-4).
    await mkdir(join(base, "vault"), { mode: 0o755 });
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it("ADR-003 codex F2 (PRD-001.R47): refuses a configuration file inside the root, also through a symlink, and accepts one outside", async () => {
    const vault = join(base, "vault");
    await symlink(join(base, "vault"), join(base, "alias"));
    const text = rulesMinimal.replace("/srv/vault", vault);
    for (const path of [join(vault, "config.yaml"), join(base, "alias", "config.yaml")]) {
      await writePrivate(path, text);
      await expect(loadConfig(path)).rejects.toThrow("configuration file: must be outside root");
    }
    // A symlink as the last component is refused before the placement check (TASK-006 AC-4).
    await symlink(join(vault, "config.yaml"), join(base, "link.yaml"));
    await expect(loadConfig(join(base, "link.yaml"))).rejects.toThrow(`${join(base, "link.yaml")} is a symbolic link; give the path of the file itself`);
    await writePrivate(join(base, "config.yaml"), text);
    expect((await loadConfig(join(base, "config.yaml"))).root).toBe(vault);
  });

  it("TASK-039 (PRD-001.R47): refuses a configuration file with a second hard link, which the placement check never saw", async () => {
    const vault = join(base, "vault");
    const text = rulesMinimal.replace("/srv/vault", vault);
    const path = join(base, "config.yaml");
    await writePrivate(path, text);
    await link(path, join(vault, "copy.yaml"));
    await expect(loadConfig(path)).rejects.toThrow(`${path} has more than one link; remove the other names for the file (find -xdev -samefile on its file system lists them)`);
    await unlink(join(vault, "copy.yaml"));
    expect((await loadConfig(path)).root).toBe(vault);
  });

  it("ADR-003 codex final recheck A2 (PRD-001.R47, PRD-001.R64): the placement check judges the file that was read", async () => {
    const vault = join(base, "vault");
    const text = rulesMinimal.replace("/srv/vault", vault);
    await writePrivate(join(vault, "planted.yaml"), text);
    await writePrivate(join(base, "outside.yaml"), text);
    const link = join(base, "config.yaml");
    await symlink(join(vault, "planted.yaml"), link);
    const read = await openConfig(link, false);
    // The path is repointed outside the root after the read and before the check.
    await rm(link);
    await symlink(join(base, "outside.yaml"), link);
    expect(await placementProblem(vault, read)).toBe("changed while it was read");
    await rm(link);
    expect(await placementProblem(vault, read)).toBe("changed while it was read");
    expect(await placementProblem(vault, await openConfig(join(base, "outside.yaml"), false))).toBeUndefined();
    expect(await placementProblem(vault, await openConfig(join(vault, "planted.yaml"), false))).toBe("must be outside root");
  });
});

describe("TASK-005 AC-5: outside-root checks by file identity", () => {
  let base: string;
  let vault: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "config-")));
    vault = join(base, "vault");
    // 0700 whatever the umask: a folder holding a link or the state or key is judged (TASK-015).
    await mkdir(vault, { mode: 0o700 });
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  type IdentityOf = (path: string) => Promise<{ readonly dev: bigint; readonly ino: bigint }>;

  const configWith = (fields: { root?: string; file?: string; keyFile?: string; stateDir?: string }): string =>
    `${rulesMinimal
      .replace("/srv/vault", fields.root ?? vault)
      .replace(/^ {2}file: .*$/mu, `  file: ${fields.file ?? join(base, "audit.jsonl")}`)
      .replace(/^ {2}keyFile: .*$/mu, `  keyFile: ${fields.keyFile ?? join(base, "audit.key")}`)}${
      fields.stateDir === undefined ? "" : `stateDir: ${fields.stateDir}\n`
    }`;

  const problemsOf = (path: string, identityOf?: IdentityOf): Promise<readonly string[]> =>
    (identityOf === undefined ? loadConfig(path) : loadConfig(path, identityOf)).then(
      () => [],
      (error: unknown) => (error instanceof ConfigError ? error.problems : [String(error)]),
    );

  /** Loads a configuration whose only placement under test is `fields`, from a file outside the root. */
  const load = async (fields: Parameters<typeof configWith>[0]): Promise<readonly string[]> => {
    const path = join(base, "config.yaml");
    await writePrivate(path, configWith(fields));
    return problemsOf(path);
  };

  it("TASK-005 AC-5 (PRD-001.R19, PRD-001.R47): a second spelling of the root is refused for all five files", async () => {
    // spelling stands for another spelling of the root (other case, bind mount): the injected stat gives it the root's identity.
    const other = join(base, "spelling");
    await mkdir(other, { mode: 0o755 });
    const rootId = await stat(vault, { bigint: true });
    const identityOf: IdentityOf = async (path) => (path === other ? rootId : stat(path, { bigint: true }));
    const path = join(other, "config.yaml");
    await writePrivate(
      path,
      configWith({ file: join(other, "audit.jsonl"), keyFile: join(other, "keys", "audit.key"), stateDir: join(other, "state") }),
    );
    expect(await problemsOf(path, identityOf)).toEqual([
      "configuration file: must be outside root",
      "audit.file: must be outside root",
      "audit.keyFile: must be outside root",
      "stateDir: must be outside root",
    ]);
    // Under real stats spelling is another folder: the identity alone refuses them.
    expect(await problemsOf(path)).toEqual([]);
    // --prev-config (cli.ts) is placed by placementProblem.
    const prev = join(other, "prev.yaml");
    await writePrivate(prev, configWith({}));
    expect(await placementProblem(vault, await openConfig(prev, false), identityOf)).toBe("must be outside root");
    expect(await placementProblem(vault, await openConfig(prev, false))).toBeUndefined();
  });

  it("TASK-005 AC-5 (PRD-001.R19): a symlinked root refuses files under its real path", async () => {
    await symlink(vault, join(base, "alias"));
    expect(await load({ root: join(base, "alias"), file: join(vault, "audit.jsonl"), stateDir: join(vault, "state") })).toEqual([
      "audit.file: must be outside root",
      "stateDir: must be outside root",
    ]);
  });

  it("TASK-005 AC-5 (PRD-001.R19): a symlink followed by .. resolves as the kernel opens it", async () => {
    await mkdir(join(vault, "sub"));
    await symlink(join(vault, "sub"), join(base, "down"));
    // Lexically base/state; the kernel follows down into the root first, so this is vault/state.
    expect(await load({ stateDir: `${join(base, "down")}/../state` })).toEqual(["stateDir: must be outside root"]);
    expect(await load({ file: `${join(base, "down")}/../audit.jsonl` })).toEqual(["audit.file: must be outside root"]);
  });

  it("TASK-005 AC-5 (PRD-001.R19): a missing suffix is placed by its nearest existing folder", async () => {
    await symlink(vault, join(base, "alias"));
    expect(await load({ stateDir: join(base, "alias", "a", "b") })).toEqual(["stateDir: must be outside root"]);
    expect(await load({ keyFile: join(base, "alias", "keys", "audit.key") })).toEqual(["audit.keyFile: must be outside root"]);
    expect(await load({ stateDir: join(base, "out", "a", "b") })).toEqual([]);
    // The server uses the location it checked: here base/state, not the spelling given.
    const path = join(base, "config.yaml");
    await writePrivate(path, configWith({ stateDir: `${base}/./state` }));
    expect((await loadConfig(path)).stateDir).toBe(join(base, "state"));
  });

  it("TASK-005 AC-5 (PRD-001.R19): an outside sibling whose name extends the root's is outside", async () => {
    await mkdir(join(base, "vault2"), { mode: 0o700 });
    expect(
      await load({ file: join(base, "vault2", "audit.jsonl"), keyFile: join(base, "vault2", "audit.key"), stateDir: join(base, "vault2") }),
    ).toEqual([]);
  });

  it("TASK-005 AC-5 (PRD-001.R19): a folder that opens elsewhere than its resolved path names is refused", async () => {
    // A procfs magic link (/proc/<pid>/root, /proc/<pid>/cwd) reads as one path and opens another:
    // the injected stat makes magic open the root while realpath names real.
    await mkdir(join(base, "real"), { mode: 0o700 });
    await symlink(join(base, "real"), join(base, "magic"));
    const rootId = await stat(vault, { bigint: true });
    const identityOf: IdentityOf = (path) => (path === join(base, "magic") ? Promise.resolve(rootId) : stat(path, { bigint: true }));
    const path = join(base, "config.yaml");
    await writePrivate(path, configWith({ file: join(base, "magic", "audit.jsonl"), stateDir: join(base, "magic", "state") }));
    expect(await problemsOf(path, identityOf)).toEqual([
      "audit.file: opens another place than its resolved path names",
      "stateDir: opens another place than its resolved path names",
    ]);
    expect(await problemsOf(path)).toEqual([]);
  });

  it.each([
    ["stateDir missing directly in a sticky folder", ["state"], ["keys", "audit.key"], "stateDir"],
    ["a folder above stateDir missing in a sticky folder", ["a", "state"], ["keys", "audit.key"], "stateDir"],
    ["the key's folder missing in a sticky folder", ["state"], ["keys", "audit.key"], "audit.keyFile"],
  ] as const)("TASK-015 recheck 2 (PRD-001.R9): %s, a link planted before the realpath and removed before the walk, is refused", async (_name, stateRel, keyRel, field) => {
    // A sticky folder, as /tmp: another user may plant a link in it. The link leads to the user's own folder.
    const sticky = join(base, "tmp");
    await mkdir(sticky);
    await chmod(sticky, 0o1777);
    const elsewhere = join(base, "elsewhere");
    await mkdir(elsewhere, { mode: 0o700 });
    const stateDir = join(sticky, ...stateRel);
    const keyFile = field === "audit.keyFile" ? join(sticky, ...keyRel) : join(base, "audit.key");
    const planted = join(sticky, field === "stateDir" ? stateRel[0] : keyRel[0]);
    await symlink(elsewhere, planted);
    const path = join(base, "config.yaml");
    await writePrivate(path, configWith({ keyFile, stateDir }));
    // The walk follows the realpaths: the link is gone when it looks at the name.
    const racing = async (at: string): Promise<Stats> => {
      if (at === planted) await unlink(at).catch(() => undefined);
      return lstat(at);
    };
    const problems = await loadConfig(path, statIdentity, hostRootType, descriptorStat, racing).then(
      () => [],
      (error: unknown) => (error instanceof ConfigError ? error.problems : [String(error)]),
    );
    expect(problems).toEqual([`${field}: changed while it was checked, or is spelled in another case or Unicode form than on disk; spell it as on disk`]);
  });

  it("TASK-005 AC-5 (PRD-001.R19): audit and state are used where they were checked, also through an outward link/..", async () => {
    // 0700 whatever the umask: the audit key and stateDir refuse a folder above them that others may write (TASK-015).
    await mkdir(join(base, "far", "sub"), { recursive: true, mode: 0o700 });
    await symlink(join(base, "far", "sub"), join(vault, "up"));
    // Lexically inside the root; the kernel follows up out of it first, so these are base/far/...
    const up = join(vault, "up");
    const path = join(base, "config.yaml");
    await writePrivate(path, configWith({ file: `${up}/../audit.jsonl`, keyFile: `${up}/../audit.key`, stateDir: `${up}/../state` }));
    const config = await loadConfig(path);
    expect([config.audit.file, config.audit.keyFile, config.stateDir]).toEqual([
      join(base, "far", "audit.jsonl"),
      join(base, "far", "audit.key"),
      join(base, "far", "state"),
    ]);
    // Retargeting the link after the start cannot move them into the root.
    await rm(up);
    await symlink(join(vault, "sub"), up);
    await mkdir(join(vault, "sub"));
    await writeAccepted(config.stateDir ?? "", acceptedOf(config));
    await (await openFileAudit({ file: config.audit.file, keyFile: config.audit.keyFile, root: config.root })).close();
    for (const name of ["audit.jsonl", "audit.key", join("state", ACCEPTED_FILE)]) await access(join(base, "far", name));
    await expect(access(join(vault, "state"))).rejects.toThrow("ENOENT");
    await expect(access(join(vault, "audit.jsonl"))).rejects.toThrow("ENOENT");
  });

  it.skipIf(process.platform !== "linux")("TASK-005 AC-5 (PRD-001.R9): a resolved path that is not UTF-8 is refused", async () => {
    // A string realpath would turn the 0xff byte into U+FFFD, a path naming another place.
    const odd = Buffer.concat([Buffer.from(`${base}/f`), Buffer.from([0xff])]);
    await mkdir(odd);
    try {
      await symlink(odd, join(base, "named"));
      expect(await load({ stateDir: join(base, "named", "state") })).toEqual(["stateDir: cannot be resolved (not UTF-8)"]);
      expect(await load({ file: join(base, "named", "audit.jsonl") })).toEqual(["audit.file: cannot be resolved (not UTF-8)"]);
    } finally {
      await rmdir(odd);
    }
  });

  it("TASK-005 AC-5 (PRD-001.R9): a location the kernel cannot resolve refuses, naming the field", async () => {
    await symlink(join(base, "none"), join(base, "dangling"));
    await symlink(join(base, "loop"), join(base, "loop"));
    await writePrivate(join(base, "plain"), "");
    expect(await load({ stateDir: join(base, "dangling", "state") })).toEqual(["stateDir: a symlink on its path leads nowhere"]);
    expect(await load({ stateDir: join(base, "dangling") })).toEqual(["stateDir: a symlink on its path leads nowhere"]);
    expect(await load({ stateDir: join(base, "loop", "x") })).toEqual(["stateDir: cannot be resolved (ELOOP)"]);
    expect(await load({ keyFile: join(base, "plain", "x", "audit.key") })).toEqual(["audit.keyFile: cannot be resolved (ENOTDIR)"]);
    expect(await load({ stateDir: `${base}/missing/../state` })).toEqual([
      "stateDir: has ., .. or an empty name after a missing folder",
    ]);
    expect(await load({ file: `${base}/logs/` })).toEqual(["audit.file: must name a file"]);
  });
});

describe("TASK-006 AC-4 (PRD-001.R9, R47): the configuration file's owner and mode", () => {
  let base: string;
  let path: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "config-owner-")));
    await mkdir(join(base, "vault"));
    path = join(base, "config.yaml");
    await writePrivate(path, rulesMinimal.replace("/srv/vault", join(base, "vault")));
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  /** The problems a load reports, or "loaded". */
  const problemsOfLoad = (load: Promise<unknown>): Promise<readonly string[] | "loaded"> =>
    load.then(
      () => "loaded",
      (error: unknown) => {
        if (error instanceof ConfigError) return error.problems;
        throw error;
      },
    );

  /** The descriptor's real stat with `uid` as its owner. */
  const ownedBy =
    (uid: number): DescriptorStat =>
    async (handle) =>
      Object.assign(await handle.stat(), { uid });

  it.each([0o664, 0o646, 0o666, 0o620, 0o602].map((m) => [m.toString(8), m] as const))("TASK-006 AC-4: mode %s, writable by group or other, is refused with one line naming the file and the fix", async (_octal, mode) => {
    await chmod(path, mode);
    expect(await problemsOfLoad(loadConfig(path))).toEqual([`${path} is writable by group or other; set mode 0600`]);
  });

  it.each([0o600, 0o644, 0o400].map((m) => [m.toString(8), m] as const))("TASK-006 AC-4: mode %s, which only its owner may write, loads", async (_octal, mode) => {
    await chmod(path, mode);
    expect(await problemsOfLoad(loadConfig(path))).toBe("loaded");
  });

  it("TASK-006 AC-4: a file another user owns is refused, checked on the descriptor the text is read from", async () => {
    await chmod(path, 0o600);
    const me = process.getuid?.() ?? 0;
    const line = `${path} is not owned by the server's user; chown it to that user`;
    expect(await problemsOfLoad(loadConfig(path, statIdentity, hostRootType, ownedBy(me + 1)))).toEqual([line]);
    expect(await problemsOfLoad(loadConfig(path, statIdentity, hostRootType, ownedBy(me)))).toBe("loaded");
  });

  it.skipIf(process.getuid?.() === 0)("TASK-006 AC-4 (W30): a file root owns is refused", async () => {
    await chmod(path, 0o644);
    expect(await problemsOfLoad(loadConfig(path, statIdentity, hostRootType, ownedBy(0)))).toEqual([
      `${path} is not owned by the server's user; chown it to that user`,
    ]);
  });

  it("TASK-006 AC-4: the owner check runs only when asked; diff's read takes a group-writable file", async () => {
    await chmod(path, 0o666);
    expect((await openConfig(path, false)).text).toContain("principals:");
    expect((await readConfigResolved(path)).root).toBe(join(base, "vault"));
    await expect(openConfig(path, descriptorStat)).rejects.toThrow(`${path} is writable by group or other; set mode 0600`);
  });

  it("TASK-006 AC-4 (adversary F1): a symbolic link as the last component is refused with one line, even to a file that would load", async () => {
    const link = join(base, "link.yaml");
    await symlink(path, link);
    expect(await problemsOfLoad(loadConfig(link))).toEqual([`${link} is a symbolic link; give the path of the file itself`]);
    expect(await problemsOfLoad(loadConfig(path))).toBe("loaded");
  });

  it("TASK-006 AC-4 (adversary F1): a note in the served vault that names another root is refused through a symlink to it", async () => {
    await mkdir(join(base, "other"));
    const note = join(base, "vault", "note.md");
    await writeFile(note, rulesMinimal.replace("/srv/vault", join(base, "other")), { mode: 0o644 });
    const link = join(base, "config.yaml");
    await rm(link);
    await symlink(note, link);
    expect(await problemsOfLoad(loadConfig(link))).toEqual([`${link} is a symbolic link; give the path of the file itself`]);
  });

  it.each([0o775, 0o757, 0o1777].map((m) => [m.toString(8), m] as const))("TASK-006 AC-4 (adversary F1): a folder with mode %s, writable by group or other, is refused with one line naming the file and the fix", async (_octal, mode) => {
    await chmod(base, mode);
    try {
      expect(await problemsOfLoad(loadConfig(path))).toEqual([`${path}: its folder ${base} is writable by group or other; move the file to a folder only its owner may write`]);
    } finally {
      await chmod(base, 0o700);
    }
  });

  it("TASK-006 AC-4 (adversary F1): a folder another user owns is refused; one the server's user or root owns loads", async () => {
    const me = process.getuid?.() ?? 0;
    const folderOwnedBy =
      (uid: number): FolderStat =>
      async (folder) =>
        Object.assign(await lstat(folder), { uid });
    const load = (uid: number) => problemsOfLoad(loadConfig(path, statIdentity, hostRootType, descriptorStat, folderOwnedBy(uid)));
    expect(await load(me === 0 ? 1 : me + 1)).toEqual([`${path}: its folder ${base} is not owned by the server's user or root; chown it to that user, but never a system folder such as /home`]);
    expect(await load(me)).toBe("loaded");
    expect(await load(0)).toBe("loaded");
  });

  /** A folder `name` in `parent`, with `mode` whatever the umask. */
  const folder = async (parent: string, name: string, mode: number): Promise<string> => {
    const made = join(parent, name);
    await mkdir(made);
    await chmod(made, mode);
    return made;
  };

  /** A note the server wrote for a caller: its user's file, 0644, naming another root. */
  const callerNote = async (parent: string, name: string): Promise<string> => {
    const other = join(base, "other");
    await mkdir(other, { recursive: true });
    const note = join(parent, name);
    await writeFile(note, rulesMinimal.replace("/srv/vault", other), { mode: 0o644 });
    await chmod(note, 0o644);
    return note;
  };

  it.each([0o777, 0o775, 0o757].map((m) => [m.toString(8), m] as const))("TASK-006 AC-4 (adversary-2 G1): a folder on the path with mode %s, writable by group or other without the sticky bit, is refused with one line naming it and the fix", async (_octal, mode) => {
    const open = await folder(base, "open", mode);
    const file = join(await folder(open, "cfg", 0o700), "config.yaml");
    await writePrivate(file, rulesMinimal.replace("/srv/vault", join(base, "vault")));
    expect(await problemsOfLoad(loadConfig(file))).toEqual([`${file}: folder ${open} on its path ${ANCESTOR_EXPOSED}`]);
  });

  it("TASK-032: a configuration path through a file or a link loop under a folder others may write names that folder", async () => {
    const open = await folder(base, "open", 0o777);
    await writeFile(join(open, "plain"), "");
    await symlink(join(open, "loop"), join(open, "loop"));
    for (const file of [join(open, "plain", "config.yaml"), join(open, "loop", "config.yaml")]) {
      expect(await problemsOfLoad(loadConfig(file)), file).toEqual([`${file}: folder ${open} on its path ${ANCESTOR_EXPOSED}`]);
    }
    // Without the exposed folder the same paths still cannot be opened.
    await chmod(open, 0o755);
    for (const file of [join(open, "plain", "config.yaml"), join(open, "loop", "config.yaml")]) {
      expect(await problemsOfLoad(loadConfig(file)), file).toEqual([`${file}: cannot open`]);
    }
  });

  it("TASK-006 AC-4 (adversary-2 G1): a configuration folder renamed away and replaced by a symlink to a vault folder, under a folder others may write, is refused", async () => {
    const shared = await folder(base, "shared", 0o777);
    const cfg = join(shared, "cfg");
    await mkdir(cfg, { mode: 0o700 });
    const file = join(cfg, "config.yaml");
    await writePrivate(file, rulesMinimal.replace("/srv/vault", join(base, "vault")));
    // Another user who may write shared/ swaps the folder for one the server writes notes into.
    await chmod(join(base, "vault"), 0o755);
    await callerNote(join(base, "vault"), "config.yaml");
    await rename(cfg, join(shared, "cfg.gone"));
    await symlink(join(base, "vault"), cfg);
    expect(await problemsOfLoad(loadConfig(file))).toEqual([`${file}: folder ${shared} on its path ${ANCESTOR_EXPOSED}`]);
  });

  it("TASK-006 AC-4 (adversary-2 G1): a folder symlink cfg/alias to a vault folder under a folder others may write is refused at that folder", async () => {
    const notes = await folder(await folder(base, "exposed", 0o777), "notes", 0o755);
    const cfg = await folder(base, "cfg", 0o700);
    await symlink(notes, join(cfg, "alias"));
    await callerNote(notes, "evil.md");
    const file = join(cfg, "alias", "evil.md");
    expect(await problemsOfLoad(loadConfig(file))).toEqual([`${file}: folder ${join(base, "exposed")} on its path ${ANCESTOR_EXPOSED}`]);
  });

  it("TASK-006 AC-4 (adversary-2 G1): a sticky folder on the path, owned by root or the server's user, is allowed; one another user owns is refused", async () => {
    const vault = join(base, "vault");
    // Real /tmp: root's, mode 1777 (macOS reaches it through the root-owned /tmp symlink).
    const tmp = await mkdtemp("/tmp/config-sticky-");
    try {
      await chmod(tmp, 0o700);
      await writePrivate(join(tmp, "config.yaml"), rulesMinimal.replace("/srv/vault", vault));
      expect(await problemsOfLoad(loadConfig(join(tmp, "config.yaml")))).toBe("loaded");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
    const sticky = await folder(base, "sticky", 0o1777);
    const file = join(await folder(sticky, "cfg", 0o700), "config.yaml");
    await writePrivate(file, rulesMinimal.replace("/srv/vault", vault));
    expect(await problemsOfLoad(loadConfig(file))).toBe("loaded");
    const me = process.getuid?.() ?? 0;
    const stickyOwnedBy: FolderStat = async (path) => Object.assign(await lstat(path), path === sticky ? { uid: me === 0 ? 1 : me + 1 } : {});
    expect(await problemsOfLoad(loadConfig(file, statIdentity, hostRootType, descriptorStat, stickyOwnedBy))).toEqual([
      `${file}: folder ${sticky} on its path is not owned by the server's user or root; chown it to that user, but never a system folder such as /home`,
    ]);
  });

  it("TASK-006 AC-4 (adversary-2 G1): a symbolic link on the path that another user owns is refused, as one planted in a sticky folder would be", async () => {
    const sticky = await folder(base, "sticky", 0o1777);
    const cfg = await folder(base, "cfg", 0o700);
    await writePrivate(join(cfg, "config.yaml"), rulesMinimal.replace("/srv/vault", join(base, "vault")));
    const link = join(sticky, "cfg");
    await symlink(cfg, link);
    const file = join(link, "config.yaml");
    expect(await problemsOfLoad(loadConfig(file))).toBe("loaded");
    const me = process.getuid?.() ?? 0;
    const linkOwnedBy: FolderStat = async (path) => Object.assign(await lstat(path), path === link ? { uid: me === 0 ? 1 : me + 1 } : {});
    expect(await problemsOfLoad(loadConfig(file, statIdentity, hostRootType, descriptorStat, linkOwnedBy))).toEqual([
      `${file}: symbolic link ${link} on its path is not owned by the server's user or root; chown it to that user, but never a system folder such as /home`,
    ]);
  });

  it("TASK-006 AC-4 (adversary-2 G1): a folder on the path that cannot be looked up is refused, not opened by the path as given", async () => {
    const failing: FolderStat = async (path) => {
      if (path === base) throw Object.assign(new Error("lookup refused"), { code: "EACCES" });
      return lstat(path);
    };
    expect(await problemsOfLoad(loadConfig(path, statIdentity, hostRootType, descriptorStat, failing))).toEqual([`${path}: cannot open`]);
  });

  it("TASK-006 AC-4 (adversary-3 H2): an unsafe / is judged and refused", async () => {
    const exposedRoot: FolderStat = async (at) => Object.assign(await lstat(at), at === "/" ? { mode: 0o40777 } : {});
    expect(await problemsOfLoad(loadConfig(path, statIdentity, hostRootType, descriptorStat, exposedRoot))).toEqual([`${path}: folder / on its path is writable by group or other without the sticky bit; move the file to a folder only its owner may write, and never chmod a system folder such as /var/log`]);
  });

  it("TASK-006 AC-4 (adversary-3 H2): a symbolic link loop on the path is refused, not followed forever", async () => {
    await symlink(join(base, "loop"), join(base, "loop"));
    expect(await problemsOfLoad(loadConfig(join(base, "loop", "config.yaml")))).toEqual([`${join(base, "loop", "config.yaml")}: cannot open`]);
  });

  it("TASK-006 AC-4 (adversary-3 H2): .. after a relative symbolic link steps back along the real path, and that folder is judged", async () => {
    const exposed = await folder(base, "exposed", 0o777);
    await folder(exposed, "inner", 0o755);
    const cfg = await folder(base, "cfg", 0o700);
    await symlink("../exposed/inner", join(cfg, "l"));
    await callerNote(exposed, "evil.md");
    // Built by hand: join would drop `l/..` lexically, as the kernel does not.
    const file = `${cfg}/l/../evil.md`;
    expect(await problemsOfLoad(loadConfig(file))).toEqual([`${file}: its folder ${exposed} is writable by group or other; move the file to a folder only its owner may write`]);
  });

  it("TASK-006 AC-4 (adversary-3 H1): a relative path from a working folder that cannot be read is a configuration error", async () => {
    const cwd = vi.spyOn(process, "cwd").mockImplementation(() => {
      throw Object.assign(new Error("uv_cwd"), { code: "ENOENT" });
    });
    try {
      expect(await problemsOfLoad(loadConfig("config.yaml"))).toEqual(["config.yaml: cannot open"]);
    } finally {
      cwd.mockRestore();
    }
  });

  it("TASK-006 AC-4 (adversary-2 G1): the open takes the real folder that was checked, not the path as given resolved again", async () => {
    const vault = join(base, "vault");
    const good = await folder(base, "good", 0o700);
    await writePrivate(join(good, "config.yaml"), rulesMinimal.replace("/srv/vault", vault));
    const bad = await folder(base, "bad", 0o777);
    await mkdir(join(base, "elsewhere"));
    await writePrivate(join(bad, "config.yaml"), rulesMinimal.replace("/srv/vault", join(base, "elsewhere")));
    const link = join(base, "link");
    await symlink(good, link);
    // Retargets the link once the lookup has checked the folder it named: only a path resolved again would see it.
    const retarget: FolderStat = async (path) => {
      const info = await lstat(path);
      if (path === good) {
        await rm(link);
        await symlink(bad, link);
      }
      return info;
    };
    // The file read is good's, and the placement check, resolving the path again, sees it changed.
    expect(await problemsOfLoad(loadConfig(join(link, "config.yaml"), statIdentity, hostRootType, descriptorStat, retarget))).toEqual(["configuration file: changed while it was read"]);
  });

  it("TASK-006 AC-4 (adversary-2 G1): a platform symlink in the path as given (macOS /var, /tmp) loads, and the folder named is the real one", async () => {
    const given = await mkdtemp(join(tmpdir(), "config-given-"));
    try {
      await chmod(given, 0o700);
      const file = join(given, "config.yaml");
      await writePrivate(file, rulesMinimal.replace("/srv/vault", join(base, "vault")));
      expect(await problemsOfLoad(loadConfig(file))).toBe("loaded");
      await chmod(given, 0o770);
      expect(await problemsOfLoad(loadConfig(file))).toEqual([`${file}: its folder ${await realpath(given)} is writable by group or other; move the file to a folder only its owner may write`]);
    } finally {
      await rm(given, { recursive: true, force: true });
    }
  });

  it("TASK-006 AC-4 (adversary F2): a FIFO is refused as not a regular file, without waiting for a writer", async () => {
    const fifo = join(base, "fifo.yaml");
    execFileSync("mkfifo", ["-m", "600", fifo]);
    const hang = new Promise<string>((resolve) => setTimeout(() => { resolve("still waiting after 2 s"); }, 2000));
    const result = await Promise.race([problemsOfLoad(loadConfig(fifo)), hang]);
    // A blocked open would pin a pool thread: a writer that comes and goes releases it.
    if (result === "still waiting after 2 s") closeSync(openSync(fifo, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK));
    expect(result).toEqual([`${fifo}: must be a regular file of at most 1048576 bytes`]);
  });

  it("TASK-006 AC-4: diff's read follows a symlink in an exposed folder without the checks", async () => {
    const link = join(base, "link.yaml");
    await symlink(path, link);
    await chmod(base, 0o777);
    try {
      expect((await readConfigResolved(link)).root).toBe(join(base, "vault"));
    } finally {
      await chmod(base, 0o700);
    }
  });
});

describe("TASK-006 AC-5 (PRD-001.R9, W31): the socket mode at load", () => {
  const SOCKET_PROBLEM = "http.socketMode: gives other users access to the socket, which serve refuses; set 0o600, or 0o660 with http.socketGroup for a group";
  let base: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "config-socket-")));
    await mkdir(join(base, "vault"));
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const withMode = (mode: string): string =>
    rulesMinimal.replace("/srv/vault", join(base, "vault")).replace("http:\n", `http:\n  socketMode: ${mode}\n`);

  it.each(["0o604", "0o666"])("TASK-006 AC-5: loadConfig refuses socket mode %s as a configuration error", async (mode) => {
    const path = join(base, "config.yaml");
    await writePrivate(path, withMode(mode));
    const refused = await loadConfig(path).then(
      () => [],
      (error: unknown) => (error instanceof ConfigError ? error.problems : [String(error)]),
    );
    // 0o666 also gives the group a bit with no socketGroup: every problem is reported (TASK-021 AC-2).
    expect(refused).toEqual(mode === "0o666" ? [SOCKET_PROBLEM, SOCKET_GROUP_REQUIRED] : [SOCKET_PROBLEM]);
  });

  it("TASK-006 AC-5: loadConfig accepts a 0o660 group socket, its group named (TASK-021)", async () => {
    const path = join(base, "config.yaml");
    await writePrivate(path, withMode("0o660").replace("http:\n", "http:\n  socketGroup: 989\n"));
    const host: SocketHost = { lstat, egid: () => 989 };
    expect((await loadConfig(path, undefined, undefined, undefined, undefined, undefined, host)).http.socketMode).toBe(0o660);
  });

  it("TASK-006 AC-5: parsing, which diff and migrate-config use, accepts the older wide mode", () => {
    expect(parseConfig(withMode("0o666")).http.socketMode).toBe(0o666);
  });
});

describe("TASK-015 (PRD-001.R9, R47): stateDir and the audit key are judged as configured", () => {
  let base: string;
  let exposed: string;
  let path: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "config-")));
    await mkdir(join(base, "vault"));
    exposed = join(base, "exposed");
    await mkdir(exposed);
    await chmod(exposed, 0o777);
    await mkdir(join(base, "elsewhere"), { mode: 0o700 });
    path = join(base, "config.yaml");
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const write = (fields: { file?: string; keyFile?: string; stateDir?: string }): Promise<void> =>
    writePrivate(
      path,
      `${rulesMinimal
        .replace("/srv/vault", join(base, "vault"))
        .replace(/^ {2}file: .*$/mu, `  file: ${fields.file ?? join(base, "audit.jsonl")}`)
        .replace(/^ {2}keyFile: .*$/mu, `  keyFile: ${fields.keyFile ?? join(base, "audit.key")}`)}${
        fields.stateDir === undefined ? "" : `stateDir: ${fields.stateDir}\n`
      }`,
    );

  const problems = (): Promise<readonly string[]> =>
    loadConfig(path).then(
      () => [],
      (error: unknown) => (error instanceof ConfigError ? error.problems : [String(error)]),
    );

  it("TASK-015 AC-1: a link in a folder others may write is refused where the configuration names it, not where it leads", async () => {
    await symlink(join(base, "elsewhere"), join(exposed, "state"));
    await symlink(join(base, "elsewhere"), join(exposed, "keys"));
    await write({ stateDir: join(exposed, "state"), keyFile: join(exposed, "keys", "audit.key") });
    const above = `folder ${exposed} on its path is writable by group or other without the sticky bit; remove that access (chmod go-w) or move`;
    expect(await problems()).toEqual([`audit.keyFile: ${above} the key`, `stateDir: ${above} stateDir`]);
  });

  it("TASK-015 AC-1: a stateDir or key folder that does not exist yet is judged by the folders that do", async () => {
    await write({ stateDir: join(exposed, "a", "state"), keyFile: join(exposed, "b", "audit.key") });
    const above = `folder ${exposed} on its path is writable by group or other without the sticky bit; remove that access (chmod go-w) or move`;
    expect(await problems()).toEqual([`audit.keyFile: ${above} the key`, `stateDir: ${above} stateDir`]);
  });

  it("TASK-016 AC-2: an audit.file folder others may write, or one under a folder they may write, is refused at load", async () => {
    await write({ file: join(exposed, "audit.jsonl") });
    expect(await problems()).toEqual([`audit.file: its folder ${exposed} is writable by group or other; move the log to a folder only its owner may write`]);
    await write({ file: join(exposed, "logs", "audit.jsonl") });
    expect(await problems()).toEqual([
      `audit.file: folder ${exposed} on its path is writable by group or other without the sticky bit; remove that access (chmod go-w) or move the log`,
    ]);
    await symlink(join(base, "elsewhere"), join(exposed, "link"));
    await write({ file: join(exposed, "link", "audit.jsonl") });
    expect(await problems()).toEqual([
      `audit.file: folder ${exposed} on its path is writable by group or other without the sticky bit; remove that access (chmod go-w) or move the log`,
    ]);
  });

  it("TASK-016 AC-2: an audit.file under folders only its owner may write, existing or not, loads", async () => {
    await chmod(exposed, 0o755);
    await write({ file: join(exposed, "audit.jsonl") });
    expect(await problems()).toEqual([]);
    await write({ file: join(exposed, "later", "audit.jsonl") });
    expect(await problems()).toEqual([]);
  });

  it("TASK-015 AC-1: a stateDir and key under folders only their owner may write, existing or not, load", async () => {
    await chmod(exposed, 0o755);
    await mkdir(join(exposed, "state"), { mode: 0o700 });
    await write({ stateDir: join(exposed, "state"), keyFile: join(exposed, "keys", "audit.key") });
    expect(await problems()).toEqual([]);
    await write({ stateDir: join(exposed, "later", "state") });
    expect(await problems()).toEqual([]);
  });
});

describe("TASK-016 AC-4 (PRD-001.R9, R47): the configuration, audit log, key and accepted state are distinct files", () => {
  let base: string;
  let path: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "config-")));
    await mkdir(join(base, "vault"));
    await mkdir(join(base, "etc"), { mode: 0o700 });
    await mkdir(join(base, "state"), { mode: 0o700 });
    path = join(base, "etc", "config.yaml");
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const write = (fields: { file?: string; keyFile?: string; stateDir?: string }): Promise<void> =>
    writePrivate(
      path,
      `${rulesMinimal
        .replace("/srv/vault", join(base, "vault"))
        .replace(/^ {2}file: .*$/mu, `  file: ${fields.file ?? join(base, "audit.jsonl")}`)
        .replace(/^ {2}keyFile: .*$/mu, `  keyFile: ${fields.keyFile ?? join(base, "audit.key")}`)}${
        fields.stateDir === undefined ? "" : `stateDir: ${fields.stateDir}\n`
      }`,
    );

  const problems = (): Promise<readonly string[]> =>
    loadConfig(path).then(
      () => [],
      (error: unknown) => (error instanceof ConfigError ? error.problems : [String(error)]),
    );

  it("TASK-016 AC-4: audit.file or audit.keyFile naming the configuration file is refused, naming both", async () => {
    await write({ file: path });
    expect(await problems()).toEqual(["audit.file: must differ from the configuration file"]);
    await write({ keyFile: path });
    expect(await problems()).toEqual(["audit.keyFile: must differ from the configuration file"]);
  });

  it("TASK-016 AC-4: a second spelling of the configuration file, through a folder link, is the same file", async () => {
    await symlink(join(base, "etc"), join(base, "alias"));
    await write({ file: join(base, "alias", "config.yaml") });
    expect(await problems()).toEqual(["audit.file: must differ from the configuration file"]);
  });

  it("TASK-016 AC-4: audit.file or audit.keyFile naming stateDir's accepted state file is refused, also through a link", async () => {
    const state = join(base, "state");
    await symlink(state, join(base, "alias"));
    await write({ stateDir: state, file: join(state, "accepted-rules.json") });
    expect(await problems()).toEqual(["stateDir's accepted-rules.json: must differ from audit.file"]);
    await write({ stateDir: state, keyFile: join(base, "alias", "accepted-rules.json") });
    expect(await problems()).toEqual(["stateDir's accepted-rules.json: must differ from audit.keyFile"]);
    await write({ stateDir: join(base, "alias"), file: join(state, "accepted-rules.json") });
    expect(await problems()).toEqual(["stateDir's accepted-rules.json: must differ from audit.file"]);
  });

  it("TASK-016 AC-4: a state file that does not exist yet, or a file beside it with another name, is not a coincidence", async () => {
    const state = join(base, "state");
    await write({ stateDir: state, file: join(state, "audit.jsonl"), keyFile: join(state, "audit.key") });
    expect(await problems()).toEqual([]);
    await write({ stateDir: join(base, "later"), file: join(base, "later", "audit.jsonl") });
    expect(await problems()).toEqual([]);
  });

  it("TASK-016 AC-4: audit.file and audit.keyFile through two spellings of one file keep their refusal", async () => {
    await symlink(base, join(base, "alias"));
    await write({ file: join(base, "x.log"), keyFile: join(base, "alias", "x.log") });
    expect(await problems()).toEqual(["audit.keyFile: must differ from audit.file"]);
  });

  it("TASK-016 AC-4, TASK-039: a hard link of the configuration as audit.file or audit.keyFile is refused at load, before any key exists", async () => {
    await write({});
    await link(path, join(base, "linked.log"));
    // The configuration now has two links, so its read refuses before the audit paths are compared.
    const twoLinks = [`${path} has more than one link; remove the other names for the file (find -xdev -samefile on its file system lists them)`];
    await write({ file: join(base, "linked.log") });
    expect(await problems()).toEqual(twoLinks);
    await write({ keyFile: join(base, "linked.log") });
    expect(await problems()).toEqual(twoLinks);
    expect(await access(join(base, "audit.key")).then(() => true, () => false)).toBe(false);
  });

  it("TASK-016 AC-4, TASK-039: a hard link of the configuration as the accepted state file is refused", async () => {
    const state = join(base, "state");
    await write({ stateDir: state });
    await link(path, join(state, "accepted-rules.json"));
    expect(await problems()).toEqual([`${path} has more than one link; remove the other names for the file (find -xdev -samefile on its file system lists them)`]);
  });

  it("TASK-016 AC-4, TASK-039: the configuration through another spelling as audit.file, audit.keyFile or the accepted state file keeps its refusal", async () => {
    await write({});
    await symlink(join(base, "etc"), join(base, "alias"));
    await write({ file: join(base, "alias", "config.yaml") });
    expect(await problems()).toEqual(["audit.file: must differ from the configuration file"]);
    await write({ keyFile: join(base, "alias", "config.yaml") });
    expect(await problems()).toEqual(["audit.keyFile: must differ from the configuration file"]);
    await mkdir(join(base, "aliased-state"));
    await symlink(path, join(base, "aliased-state", "accepted-rules.json"));
    await write({ stateDir: join(base, "aliased-state") });
    expect(await problems()).toEqual(["stateDir's accepted-rules.json: must differ from the configuration file"]);
  });

  it("TASK-016 AC-4: audit.keyFile hard-linked to audit.file is refused", async () => {
    await writeFile(join(base, "audit.jsonl"), "", { mode: 0o600 });
    await link(join(base, "audit.jsonl"), join(base, "audit.key"));
    await write({});
    expect(await problems()).toEqual(["audit.keyFile: must differ from audit.file"]);
  });

  it("TASK-016 AC-4: on a case-insensitive volume, CONFIG.yaml is the configuration file config.yaml", async (context) => {
    await write({});
    if (await access(join(base, "etc", "CONFIG.yaml")).then(() => false, () => true)) context.skip();
    await write({ file: join(base, "etc", "CONFIG.yaml") });
    expect(await problems()).toEqual(["audit.file: must differ from the configuration file"]);
  });
});

describe("TASK-017 AC-1, AC-2 (PRD-001.R22, PRD-001.R9): the socket's folder is judged at load", () => {
  let base: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "config-sockdir-")));
    await mkdir(join(base, "vault"), { mode: 0o700 });
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const configFor = (socket: string): string =>
    rulesMinimal
      .replace("/srv/vault", join(base, "vault"))
      .replace(/^ {2}file: .*$/mu, `  file: ${join(base, "audit.jsonl")}`)
      .replace(/^ {2}keyFile: .*$/mu, `  keyFile: ${join(base, "audit.key")}`)
      .replace(`socket: ${SOCKET}`, `socket: ${socket}`);

  const load = async (socket: string, folderOf?: FolderStat): Promise<readonly string[]> => {
    const path = join(base, "config.yaml");
    await writePrivate(path, configFor(socket));
    return loadConfig(path, undefined, undefined, undefined, folderOf).then(
      () => [],
      (error: unknown) => (error instanceof ConfigError ? error.problems : [String(error)]),
    );
  };

  const folder = async (name: string, mode: number): Promise<string> => {
    const path = join(base, name);
    await mkdir(path, { mode: 0o700 });
    await chmod(path, mode);
    return path;
  };

  it.each([0o770, 0o775, 0o707, 0o777])("TASK-017 AC-1: a socket folder with mode %o is refused, naming the folder and the fix, before any audit file or key", async (mode) => {
    const dir = await folder("sock", mode);
    const problems = await load(join(dir, "mcp.sock"));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`http.socket: its folder ${dir}`);
    expect(problems[0]).toContain("writable by group or other; move the socket to a folder only its owner may write");
    for (const name of ["audit.jsonl", "audit.key"]) await expect(access(join(base, name))).rejects.toThrow("ENOENT");
  });

  it("TASK-017 AC-1: a socket directly in a sticky folder (as /tmp) is refused", async () => {
    const dir = await folder("tmp", 0o1777);
    const problems = await load(join(dir, "mcp.sock"));
    expect(problems.join("\n")).toContain(`http.socket: its folder ${dir}`);
  });

  it("TASK-017 AC-1: a folder others may write above the socket's folder is refused, unless sticky", async () => {
    const open = await folder("open", 0o777);
    await mkdir(join(open, "inner"), { mode: 0o700 });
    expect((await load(join(open, "inner", "mcp.sock"))).join("\n")).toContain(`http.socket: folder ${open} on its path`);
    await chmod(open, 0o1777);
    expect(await load(join(open, "inner", "mcp.sock"))).toEqual([]);
  });

  it("TASK-017 AC-1: a setgid folder that is not group writable passes", async () => {
    const dir = await folder("run", 0o2750);
    expect(await load(join(dir, "mcp.sock"))).toEqual([]);
  });

  it("TASK-047 AC-1: a socket inside the vault root is refused, directly, in a folder of it and through a link", async () => {
    const vault = join(base, "vault");
    await mkdir(join(vault, "run"), { mode: 0o700 });
    await symlink(join(vault, "run"), join(base, "link"));
    for (const dir of [vault, join(vault, "run"), join(base, "link")]) {
      expect(await load(join(dir, "mcp.sock")), dir).toEqual(["http.socket: must be outside root"]);
    }
  });

  it("TASK-017 AC-1: a missing socket folder is refused at load, even under a sticky folder", async () => {
    const sticky = await folder("tmp", 0o1777);
    const missing = join(sticky, "late");
    expect(await load(join(missing, "mcp.sock"))).toEqual([
      `http.socket: folder ${missing} does not exist; create it before start (tmpfiles.d, or RuntimeDirectory= in a system unit)`,
    ]);
    for (const name of ["audit.jsonl", "audit.key"]) await expect(access(join(base, name))).rejects.toThrow("ENOENT");
  });

  it("TASK-017 AC-1: a folder removed after the existence check, as the judging walk reaches its parent, is refused", async () => {
    const sticky = await folder("tmp", 0o1777);
    const late = join(sticky, "late");
    await mkdir(late, { mode: 0o777 });
    await chmod(late, 0o777);
    const vanishing: FolderStat = async (path) => {
      const info = await lstat(path);
      if (path === sticky) await rmdir(late);
      return info;
    };
    expect(await load(join(late, "mcp.sock"), vanishing)).toEqual([
      `http.socket: folder ${late} does not exist; create it before start (tmpfiles.d, or RuntimeDirectory= in a system unit)`,
    ]);
  });

  it("TASK-017 AC-1: a link on the socket's path as configured, owned by another user, is refused though its target is fine", async () => {
    const me = process.getuid?.() ?? 0;
    const dir = await folder("real", 0o700);
    const link = join(base, "link");
    await symlink(dir, link);
    const foreign: FolderStat = async (path) => Object.assign(await lstat(path), path === link ? { uid: me === 0 ? 1 : me + 1 } : {});
    expect((await load(join(link, "mcp.sock"), foreign)).join("\n")).toContain("http.socket:");
    expect(await load(join(link, "mcp.sock"))).toEqual([]);
  });

  it("TASK-017 AC-2: the socket is bound in the real folder judged, not through a link", async () => {
    const dir = await folder("real", 0o700);
    await symlink(dir, join(base, "link"));
    const path = join(base, "config.yaml");
    await writePrivate(path, configFor(join(base, "link", "mcp.sock")));
    expect((await loadConfig(path)).http.socket).toBe(join(dir, "mcp.sock"));
  });
});

describe("TASK-021 (PRD-001.R22, PRD-001.R9, W93): http.socketGroup", () => {
  let base: string;
  let run: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "config-sockgroup-")));
    await mkdir(join(base, "vault"), { mode: 0o700 });
    run = join(base, "run");
    await mkdir(run, { mode: 0o700 });
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const text = (http: string): string =>
    rulesMinimal
      .replace("/srv/vault", join(base, "vault"))
      .replace(/^ {2}file: .*$/mu, `  file: ${join(base, "audit.jsonl")}`)
      .replace(/^ {2}keyFile: .*$/mu, `  keyFile: ${join(base, "audit.key")}`)
      .replace(`  socket: ${SOCKET}\n`, http);
  const onSocket = (rest: string): string => text(`  socket: ${join(run, "mcp.sock")}\n${rest}`);

  /** The socket folder as it is, but with the given setgid bit and group; the server's group is `egid`. */
  const hostOf = (egid: number, folder?: { readonly setgid: boolean; readonly gid: number }): SocketHost => ({
    lstat: async (path) => {
      const info = await lstat(path);
      if (folder === undefined) return info;
      return { gid: folder.gid, mode: folder.setgid ? info.mode | 0o2000 : info.mode & ~0o2000, isDirectory: () => info.isDirectory(), isSocket: () => info.isSocket() };
    },
    egid: () => egid,
  });
  const noLookup: GroupLookup = () => Promise.reject(new Error("the group database was asked"));
  const groups = (known: Readonly<Record<string, number>>): GroupLookup => (name) => Promise.resolve(known[name]);

  const load = async (yaml: string, groupOf: GroupLookup = noLookup, host: SocketHost = hostOf(989)): Promise<Awaited<ReturnType<typeof loadConfig>>["http"] | readonly string[]> => {
    const path = join(base, "config.yaml");
    await writePrivate(path, yaml);
    return loadConfig(path, undefined, undefined, undefined, undefined, groupOf, host).then(
      (config) => config.http,
      (error: unknown) => (error instanceof ConfigError ? error.problems : [String(error)]),
    );
  };

  it("TASK-021 AC-1: parsing accepts a group name or a numeric gid, as written", () => {
    expect(parseConfig(onSocket("  socketMode: 0o660\n  socketGroup: cloudflared\n")).http.socketGroup).toBe("cloudflared");
    expect(parseConfig(onSocket("  socketMode: 0o660\n  socketGroup: 989\n")).http.socketGroup).toBe(989);
    expect(parseConfig(onSocket("  socketMode: 0o660\n  socketGroup: 0\n")).http.socketGroup).toBe(0);
    expect(parseConfig(onSocket("  socketGroup: 4294967294\n")).http.socketGroup).toBe(4294967294);
    expect(parseConfig(onSocket("")).http).not.toHaveProperty("socketGroup");
    expect(parseConfig(onSocket("  socketGroup: mcp\n")).http).not.toHaveProperty("socketGid");
  });

  it.each([
    ['"989"', "http.socketGroup: write a gid as a number, without quotes"],
    ["-1", "http.socketGroup: must be an integer from 0 to 4294967294"],
    ["4294967295", "http.socketGroup: must be an integer from 0 to 4294967294"],
    ["1.5", "http.socketGroup: must be an integer from 0 to 4294967294"],
    ["true", "http.socketGroup: must be a group name or a gid"],
    ['""', "http.socketGroup: must be a group name or a gid"],
    ["[mcp]", "http.socketGroup: must be a group name or a gid"],
    ["~", "http.socketGroup: must be a group name or a gid"],
    ['"-s"', "http.socketGroup: must be a group name of letters"],
    ['"a:b"', "http.socketGroup: must be a group name of letters"],
    ['"two words"', "http.socketGroup: must be a group name of letters"],
  ])("TASK-021 AC-1: socketGroup %s is refused when parsed", (value, problem) => {
    const problems = problemsOf(onSocket(`  socketMode: 0o660\n  socketGroup: ${value}\n`));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(problem);
  });

  it("TASK-021 AC-1: socketGroup with TCP listening is an error, also when parsed for diff and migrate-config", async () => {
    for (const value of ["mcp", "989"]) {
      const yaml = text(`  host: 127.0.0.1\n  port: 8080\n  socketGroup: ${value}\n`);
      expect(problemsOf(yaml)).toEqual([SOCKET_GROUP_WITHOUT_SOCKET]);
      expect(await load(yaml)).toEqual([SOCKET_GROUP_WITHOUT_SOCKET]);
    }
  });

  it("TASK-021 AC-1: a name resolves through the group database to the gid a start checks; a gid is never looked up", async () => {
    expect(await load(onSocket("  socketMode: 0o660\n  socketGroup: cloudflared\n"), groups({ cloudflared: 989 }))).toMatchObject({
      socketGroup: "cloudflared",
      socketGid: 989,
    });
    expect(await load(onSocket("  socketMode: 0o660\n  socketGroup: 989\n"), noLookup)).toMatchObject({ socketGroup: 989, socketGid: 989 });
  });

  it("TASK-021 AC-1: a name the group database lacks refuses the load, before any audit file or key", async () => {
    expect(await load(onSocket("  socketMode: 0o660\n  socketGroup: cloudflared\n"), groups({}))).toEqual([
      "http.socketGroup: the system's group database (getent group) has no group cloudflared; name an existing group, or write its gid as a number",
    ]);
    for (const name of ["audit.jsonl", "audit.key"]) await expect(access(join(base, name))).rejects.toThrow("ENOENT");
  });

  it("TASK-021 AC-1: a lookup that fails refuses the load with its reason", async () => {
    const failing: GroupLookup = () => Promise.reject(new Error("http.socketGroup: cannot look up group cloudflared: /usr/bin/getent failed"));
    expect(await load(onSocket("  socketMode: 0o660\n  socketGroup: cloudflared\n"), failing)).toEqual([
      "http.socketGroup: cannot look up group cloudflared: /usr/bin/getent failed",
    ]);
  });

  it("TASK-021 AC-1: the release lookup is getent; an unknown name refuses on a host with getent, and the lookup is named where there is none", async () => {
    const path = join(base, "config.yaml");
    await writePrivate(path, onSocket("  socketMode: 0o660\n  socketGroup: no-such-group-task-021\n"));
    const problems = await loadConfig(path).then(
      () => [],
      (error: unknown) => (error instanceof ConfigError ? error.problems : [String(error)]),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^http\.socketGroup: (?:the system's group database \(getent group\) has no group no-such-group-task-021|cannot look up group no-such-group-task-021: no getent at )/u);
  });

  it.each(["0o660", "0o640", "0o610", "0o670"])("TASK-021 AC-2: socket mode %s without socketGroup refuses the load, naming the key and both fixes", async (mode) => {
    expect(await load(onSocket(`  socketMode: ${mode}\n`))).toEqual([SOCKET_GROUP_REQUIRED]);
    expect(SOCKET_GROUP_REQUIRED).toBe(
      "http.socketGroup: required when http.socketMode gives the group access, so the start can check which group gets it; set socketGroup to the group that may connect (a name or a gid), or set socketMode 0o600",
    );
    for (const name of ["audit.jsonl", "audit.key"]) await expect(access(join(base, name))).rejects.toThrow("ENOENT");
  });

  it("TASK-021 AC-2: parsing, which diff and migrate-config use, accepts an older group socket without the key", () => {
    expect(parseConfig(onSocket("  socketMode: 0o660\n")).http.socketMode).toBe(0o660);
  });

  it("TASK-021 AC-2, AC-5: a 0o600 socket loads without the key, with nothing asked of the group database or the host", async () => {
    const never: SocketHost = {
      lstat: () => Promise.reject(new Error("the group checks ran")),
      egid: () => {
        throw new Error("the group checks ran");
      },
    };
    for (const yaml of [onSocket(""), onSocket("  socketMode: 0o600\n")]) {
      const http = await load(yaml, noLookup, never);
      expect(http).toEqual({ socket: join(run, "mcp.sock"), socketMode: 0o600, allowNonLoopback: false, origins: [], paths: ["/mcp"] });
    }
  });

  it("TASK-021 AC-5: a TCP listener loads as before, with nothing asked of the group database or the host", async () => {
    const never: SocketHost = {
      lstat: () => Promise.reject(new Error("the group checks ran")),
      egid: () => {
        throw new Error("the group checks ran");
      },
    };
    expect(await load(text("  host: 127.0.0.1\n  port: 8080\n"), noLookup, never)).toEqual({
      socketMode: 0o600,
      host: "127.0.0.1",
      port: 8080,
      allowNonLoopback: false,
      origins: [],
      paths: ["/mcp"],
    });
  });

  it("TASK-021 AC-2: with 0o600 and the key set, the check still runs", async () => {
    expect(await load(onSocket("  socketGroup: 989\n"), noLookup, hostOf(989))).toMatchObject({ socketMode: 0o600, socketGid: 989 });
    expect(await load(onSocket("  socketGroup: 989\n"), noLookup, hostOf(100))).toEqual([
      `http.socketGroup: the socket would get group gid 100 (the server's group, as its folder ${run} is not setgid), not gid 989; give the socket's folder that group and the setgid bit (mode 2750), or run the server with that group`,
    ]);
    expect(await load(onSocket("  socketGroup: mcp\n"), groups({}), hostOf(989))).toHaveLength(1);
  });

  it("TASK-021 AC-3: a load predicts the group from the folder judged: a setgid folder's group, else the server's, naming expected and actual", async () => {
    const yaml = onSocket("  socketMode: 0o660\n  socketGroup: cloudflared\n");
    const known = groups({ cloudflared: 989 });
    expect(await load(yaml, known, hostOf(100, { setgid: true, gid: 989 }))).toMatchObject({ socketGid: 989 });
    expect(await load(yaml, known, hostOf(989, { setgid: false, gid: 100 }))).toMatchObject({ socketGid: 989 });
    expect(await load(yaml, known, hostOf(989, { setgid: true, gid: 100 }))).toEqual([
      `http.socketGroup: the socket would get group gid 100 (the group of its setgid folder ${run}), not cloudflared (gid 989); give the socket's folder that group and the setgid bit (mode 2750), or run the server with that group`,
    ]);
    expect(await load(yaml, known, hostOf(100, { setgid: false, gid: 989 }))).toEqual([
      `http.socketGroup: the socket would get group gid 100 (the server's group, as its folder ${run} is not setgid), not cloudflared (gid 989); give the socket's folder that group and the setgid bit (mode 2750), or run the server with that group`,
    ]);
    for (const name of ["audit.jsonl", "audit.key"]) await expect(access(join(base, name))).rejects.toThrow("ENOENT");
  });

  it("TASK-021 AC-3: the folder read is the real one judged, not a link to it", async () => {
    await symlink(run, join(base, "link"));
    const seen: string[] = [];
    const host: SocketHost = {
      lstat: (path) => {
        seen.push(path);
        return lstat(path);
      },
      egid: () => 989,
    };
    const http = await load(text(`  socket: ${join(base, "link", "mcp.sock")}\n  socketMode: 0o660\n  socketGroup: 989\n`), noLookup, host);
    expect(http).toMatchObject({ socket: join(run, "mcp.sock"), socketGid: 989 });
    expect(seen).toEqual([run]);
  });

  it("TASK-021 AC-3: a refused socket folder is one problem; the group is not judged on a folder that failed", async () => {
    await chmod(run, 0o777);
    const problems = await load(onSocket("  socketMode: 0o660\n  socketGroup: 989\n"), noLookup, hostOf(100));
    expect(problems).toHaveLength(1);
    expect((problems as readonly string[])[0]).toContain(`http.socket: its folder ${run}`);
  });

  it("TASK-021 AC-2: an unknown key beside it is still refused, so a misspelling never passes as no group", () => {
    expect(problemsOf(onSocket("  socketMode: 0o600\n  socketgroup: mcp\n"))).toEqual(["http.socketgroup: unknown key"]);
  });
});

describe("TASK-023 start-check messages and refusals", () => {
  let base: string;
  let path: string;
  let run: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "config-t023-")));
    await mkdir(join(base, "vault"), { mode: 0o700 });
    run = join(base, "run");
    await mkdir(run, { mode: 0o700 });
    path = join(base, "config.yaml");
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const text = (fields: { file?: string; keyFile?: string; stateDir?: string; http?: string } = {}): string =>
    `${rulesMinimal
      .replace("/srv/vault", join(base, "vault"))
      .replace(/^ {2}file: .*$/mu, `  file: ${fields.file ?? join(base, "audit.jsonl")}`)
      .replace(/^ {2}keyFile: .*$/mu, `  keyFile: ${fields.keyFile ?? join(base, "audit.key")}`)
      .replace(`  socket: ${SOCKET}\n`, `  socket: ${join(run, "mcp.sock")}\n${fields.http ?? ""}`)}${
      fields.stateDir === undefined ? "" : `stateDir: ${fields.stateDir}\n`
    }`;

  const problems = async (fields?: Parameters<typeof text>[0], socketHost?: SocketHost): Promise<readonly string[]> => {
    await writePrivate(path, text(fields));
    return loadConfig(path, undefined, undefined, undefined, undefined, undefined, socketHost).then(
      () => [],
      (error: unknown) => (error instanceof ConfigError ? error.problems : [String(error)]),
    );
  };

  const parseProblems = (yaml: string): readonly string[] => {
    try {
      parseConfig(yaml);
      return [];
    } catch (error) {
      return error instanceof ConfigError ? error.problems : [String(error)];
    }
  };

  it("TASK-023 AC-1: under a setgid folder of another group a group socket is refused, naming that folder", async () => {
    const host: SocketHost = {
      lstat: async (at) => {
        const info = await lstat(at);
        return { gid: 100, mode: info.mode | 0o2000, isDirectory: () => info.isDirectory(), isSocket: () => info.isSocket() };
      },
      egid: () => 989,
    };
    expect(await problems({ http: "  socketMode: 0o660\n  socketGroup: 989\n" }, host)).toEqual([
      expect.stringContaining(`the socket would get group gid 100 (the group of its setgid folder ${run})`),
    ]);
  });

  const MODE = "http.socketMode: must be a permission mode from 0 to 0o777, written as 0o660 is: 0660 and 660 are read as decimal numbers";

  it.each(["0660", "660", "0600", "0400", "0440", "00", "0400.0", "0400e0", "+0400.", "-1", "1.5", '"0660"'])("TASK-023 AC-2: socketMode %s is refused, naming the 0o form", (mode) => {
    expect(parseProblems(text({ http: `  socketMode: ${mode}\n` }))).toEqual([MODE]);
  });

  it.each(["0o660", "0o600", "0", "384", "0x180"])("TASK-023 AC-2: socketMode %s is read as before", (mode) => {
    expect(parseProblems(text({ http: `  socketMode: ${mode}\n` }))).toEqual([]);
  });

  const MODE_1_1 = "http.socketMode: must be a permission mode from 0 to 0o777, written as 0660 is under %YAML 1.1";
  const yaml11 = (mode: string): string => `%YAML 1.1\n---\n${text({ http: `  socketMode: ${mode}\n` })}`;

  it("TASK-023 AC-2: under %YAML 1.1 an octal 0660 loads as 0o660", () => {
    expect(parseConfig(yaml11("0660")).http.socketMode).toBe(0o660);
  });

  it.each(["660", "0400.0", "0o660"])("TASK-023 AC-2: under %%YAML 1.1 socketMode %s is refused, naming the 0660 form", (mode) => {
    expect(parseProblems(yaml11(mode))).toEqual([MODE_1_1]);
  });

  it("TASK-023 AC-2: a leading-zero socketMode is reported with the file's other problems", () => {
    expect(parseProblems(`${text({ http: "  socketMode: 0400\n" })}extra: 1\n`)).toEqual(["extra: unknown key", MODE]);
  });

  it("TASK-023 AC-2: a stateDir that does not exist yet with a trailing slash is refused, naming the slash", async () => {
    expect(await problems({ stateDir: `${join(base, "state")}/` })).toEqual([
      "stateDir: has a trailing or doubled slash after a folder that does not exist; remove it",
    ]);
  });

  it("TASK-023 AC-2: an origin with a trailing slash is refused at start, naming the origin to write; parsing keeps it", async () => {
    const http = "  origins: [https://app.example.com, https://chat.example.com/]\n";
    expect(await problems({ http })).toEqual([
      "http.origins[1]: has a trailing slash, so it never matches an Origin header; write https://chat.example.com",
    ]);
    expect(parseConfig(text({ http })).http.origins).toHaveLength(2);
    expect(await problems({ http: "  origins: [https://chat.example.com]\n" })).toEqual([]);
  });

  const BY_SPELLING = " by more than letter case or Unicode form";

  it.each([
    ["letter case", "Audit.LOG", "audit.log"],
    ["Unicode form", "caf\u00e9.log", "cafe\u0301.log"],
    ["a missing folder's case", "Later/a.log", "later/a.log"],
  ])("TASK-023 AC-3: two files not yet created that differ only in %s are refused", async (_, one, other) => {
    expect(await problems({ file: join(base, one), keyFile: join(base, other) })).toEqual([`audit.keyFile: must differ from audit.file${BY_SPELLING}`]);
  });

  it("TASK-023 AC-3: the state file not yet created is compared the same way", async () => {
    const state = join(base, "state");
    expect(await problems({ stateDir: state, file: join(state, "Accepted-Rules.JSON") })).toEqual([
      `stateDir's ${ACCEPTED_FILE}: must differ from audit.file${BY_SPELLING}`,
    ]);
  });

  it("TASK-023 AC-3: files of different names, or of one name in different folders, load", async () => {
    await mkdir(join(base, "a"), { mode: 0o700 });
    await mkdir(join(base, "b"), { mode: 0o700 });
    expect(await problems({ file: join(base, "a", "x"), keyFile: join(base, "b", "X") })).toEqual([]);
  });

  /** A descriptor stat that makes the handle's close fail, after closing it, and reports `uid` as the owner. */
  const closeFails =
    (uid?: number): DescriptorStat =>
    async (handle) => {
      const info = await handle.stat();
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        throw new Error("close failed");
      };
      return Object.assign(info, uid === undefined ? {} : { uid });
    };

  it("TASK-023 AC-4: a close() that fails does not hide the refusal, and still fails a read that passed", async () => {
    await writePrivate(path, text());
    await expect(openConfig(path, closeFails((process.getuid?.() ?? 0) + 1))).rejects.toThrow("is not owned by");
    await expect(openConfig(path, closeFails())).rejects.toThrow("close failed");
  });

  it("TASK-023 AC-4: a missing folder or file under an unsafe folder reports the unsafe folder", async () => {
    const open = join(base, "open");
    await mkdir(open);
    await chmod(open, 0o777);
    await expect(openConfig(join(open, "no", "config.yaml"), descriptorStat)).rejects.toThrow(`folder ${open} on its path is writable by group or other`);
    await expect(openConfig(join(open, "config.yaml"), descriptorStat)).rejects.toThrow(`its folder ${open} is writable by group or other`);
    await expect(openConfig(join(run, "no", "config.yaml"), descriptorStat)).rejects.toThrow("cannot open");
  });
});
