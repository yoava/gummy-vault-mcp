import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_BOUNDS, DEFAULT_TYPES, loadConfig, parseConfig } from "./config.js";

const minimal = `
root: /srv/vault
audit:
  file: /var/log/gummy/audit.jsonl
  keyFile: /etc/gummy/audit.key
http:
  socket: /run/gummy/mcp.sock
cloudflare:
  teamDomain: https://example.cloudflareaccess.com
  audience: example-audience
grants:
  - issuer: https://example.cloudflareaccess.com
    subject: user@example.com
    tools: [list, search, read]
    paths: ["**"]
`;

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
    expect(config.http).toEqual({ socket: "/run/gummy/mcp.sock", socketMode: 0o600, allowNonLoopback: false, origins: [] });
    expect(config.grants).toHaveLength(1);
    expect(config.include).toEqual([]);
  });

  it("PRD-001.R52: every bound is configurable", () => {
    const config = parseConfig(`${minimal}bounds:\n  fileBytes: 10\n  timeMs: 5\n`);
    expect(config.bounds).toEqual({ ...DEFAULT_BOUNDS, fileBytes: 10, timeMs: 5 });
  });

  it("PRD-001.R3: types replace the default allowlist", () => {
    expect(parseConfig(`${minimal}types:\n  md: text/markdown\n`).types).toEqual({ md: "text/markdown" });
  });

  it.each([
    ["an unknown top-level key", `${minimal}extra: 1\n`, "extra: unknown key"],
    ["an unknown nested key", `${minimal}bounds:\n  fileByte: 1\n`, "bounds.fileByte: unknown key"],
    ["a zero bound", `${minimal}bounds:\n  fileBytes: 0\n`, "bounds.fileBytes"],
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
    ["no listener", minimal.replace("  socket: /run/gummy/mcp.sock\n", "  origins: []\n"), "http: set socket, or host and port"],
    ["a non-loopback host", minimal.replace("  socket: /run/gummy/mcp.sock\n", "  host: 0.0.0.0\n  port: 8080\n"), "http.host is not a loopback address"],
    ["a socket and a port", minimal.replace("  socket: /run/gummy/mcp.sock\n", "  socket: /run/gummy/mcp.sock\n  host: 127.0.0.1\n  port: 8080\n"), "not both"],
    ["a port without a host", minimal.replace("  socket: /run/gummy/mcp.sock\n", "  port: 8080\n"), "http: set socket, or host and port"],
    ["localhost by name", minimal.replace("  socket: /run/gummy/mcp.sock\n", "  host: localhost\n  port: 8080\n"), "http.host is not a loopback address"],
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
    const text = minimal.replace("  socket: /run/gummy/mcp.sock\n", "  host: 0.0.0.0\n  port: 8080\n  allowNonLoopback: true\n");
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
    await writeFile(path, minimal.replace("/srv/vault", join(base, "vault", "..", "vault")));
    expect((await loadConfig(path)).root).toBe(join(base, "vault"));
  });

  it("PRD-001.R19: refuses an audit log or key inside the root, also through a symlinked folder", async () => {
    const path = join(base, "config.yaml");
    const vault = join(base, "vault");
    await symlink(vault, join(base, "alias"));
    await writeFile(
      path,
      minimal
        .replace("/srv/vault", vault)
        .replace("/var/log/gummy/audit.jsonl", join(vault, "audit.md"))
        .replace("/etc/gummy/audit.key", join(base, "alias", "audit.key")),
    );
    const problems = await loadConfig(path).then(
      () => [],
      (error: unknown) => (error instanceof ConfigError ? error.problems : []),
    );
    expect(problems).toEqual(["audit.file: must be outside root", "audit.keyFile: must be outside root"]);
    await writeFile(path, minimal.replace("/srv/vault", vault).replace("/etc/gummy/audit.key", "/var/log/gummy/audit.jsonl"));
    await expect(loadConfig(path)).rejects.toThrow("audit.keyFile: must differ from audit.file");
  });

  it("PRD-001.R9: refuses a missing root, a missing file and invalid UTF-8", async () => {
    const path = join(base, "config.yaml");
    await writeFile(path, minimal.replace("/srv/vault", join(base, "absent")));
    await expect(loadConfig(path)).rejects.toThrow("root: must be an existing folder");
    await expect(loadConfig(join(base, "none.yaml"))).rejects.toThrow(ConfigError);
    await writeFile(path, new Uint8Array([0xff, 0x0a]));
    await expect(loadConfig(path)).rejects.toThrow("not readable UTF-8");
  });
});

describe("example configuration", () => {
  it("PRD-001.R47: the shipped example loads and documents every option", async () => {
    const { readFile } = await import("node:fs/promises");
    const text = await readFile(new URL("../../examples/config.example.yaml", import.meta.url), "utf8");
    const config = parseConfig(text);
    expect(config.bounds).toEqual(DEFAULT_BOUNDS);
    expect(config.types).toEqual(DEFAULT_TYPES);
    for (const key of ["include", "exclude", "frontmatter", "tags", "socketMode", "host", "port", "allowNonLoopback", "origins", "keyFile", "teamDomain", "audience", "issuer", "subject", "tools", "paths", ...Object.keys(DEFAULT_BOUNDS)]) {
      expect(text).toContain(`${key}:`);
    }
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
    expect(config.grants[0]?.tools).toEqual(["list", "search", "read", "create", "edit", "move", "delete", "*"]);
    expect(config.grants[1]).toEqual({
      issuer: "https://example.cloudflareaccess.com",
      email: "user@example.com",
      tools: ["read"],
      paths: ["**"],
    });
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
