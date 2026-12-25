import type * as Fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run, USAGE } from "./cli.js";
import { acceptedOf, writeAccepted } from "./config/accepted.js";
import { parseConfig } from "./config/config.js";
import type { Host } from "./fs/host.js";
import type { Wiring } from "./wiring.js";

/** Open flags reported absent, as on Windows; every other `fs.constants` value is the platform's. */
const absentFlags = vi.hoisted(() => new Set<string>());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>();
  const constants = { ...actual.constants };
  for (const name of ["O_NOFOLLOW", "O_NOCTTY"] as const) {
    Object.defineProperty(constants, name, { enumerable: true, get: () => (absentFlags.has(name) ? undefined : actual.constants[name]) });
  }
  return { ...actual, constants };
});

vi.mock("node:fs/promises", async (actual) => (await import("./resolver/testing.js")).recordingFsPromises(await actual()));


const manifest = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

async function capture(args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(args, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out, err };
}

describe("cli", () => {
  it("prints the package version for --version", async () => {
    expect(await capture(["--version"])).toEqual({
      code: 0,
      out: [manifest.version],
      err: [],
    });
  });

  it("rejects anything else with a usage error", async () => {
    for (const args of [
      ["--nope"],
      ["serve"],
      ["serve", "--config"],
      ["dry-run", "-c", "x"],
      ["serve", "--config", "x", "--prev-config"],
      ["diff", "--config"],
      ["diff", "--config", "old", "new", "more"],
      ["migrate-config", "--config", "x", "y"],
    ]) {
      const result = await capture(args);
      expect(result.code).toBe(2);
      expect(result.out).toEqual([]);
      expect(result.err).toEqual([USAGE]);
    }
  });

  it("closes the listener, the view and the audit when the start record fails", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "gvm-cli-")));
    const socket = join(dir, "mcp.sock");
    const closed: string[] = [];
    const config = parseConfig(`root: /srv/example-vault
audit: { file: /var/lib/gummy/audit.jsonl, keyFile: /etc/gummy/audit.key }
http: { socket: ${socket} }
cloudflare: { teamDomain: "https://example.cloudflareaccess.com", audience: example-audience }
principals: { owner: { issuer: "https://example.cloudflareaccess.com", email: owner@example.com } }
rules: [{ id: all, files: { path: ["**"] }, allow: { owner: ["*"] } }]
stateDir: ${join(dir, "state")}
`);
    await writeAccepted(join(dir, "state"), acceptedOf(config));
        const wiring: Wiring = {
      loadConfig: () => Promise.resolve(config),
      audit: () =>
        Promise.resolve({
          append: (record) => (record.event === "start" ? Promise.reject(new Error("disk full")) : Promise.resolve()),
          hashPath: () => "h",
          failed: false,
          close: () => {
            closed.push("audit");
            return Promise.resolve();
          },
        }),
      tools: () =>
        Promise.resolve({
          tools: {
            list: () => Promise.reject(new Error("unused")),
            search: () => Promise.reject(new Error("unused")),
            read: () => Promise.reject(new Error("unused")),
            invalid: () => Promise.reject(new Error("unused")),
          },
          close: () => {
            closed.push("view");
            return Promise.resolve();
          },
        }),
      authenticate: () => () => Promise.resolve({ ok: false, reason: "missing-assertion" }),
      checkWrites: () => Promise.resolve(),
      dryRun: () => Promise.reject(new Error("unused")),
      inspect: () => Promise.reject(new Error("unused")),
    };
    const err: string[] = [];
    try {
      const code = await run(["serve", "--config", "c.yaml"], { out: () => undefined, err: (l) => err.push(l) }, {
        wiring,
        untilStopped: () => Promise.resolve(),
        host: { platform: "linux", wsl: "none" },
      });
      expect(code).toBe(1);
      expect(err).toEqual(["serve: disk full"]);
      expect(closed).toEqual(["view", "audit"]);
      expect(existsSync(socket)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("TASK-006 AC-1 (PRD-001.R9): a platform without an open flag", () => {
  type Result = { code: number; out: string[]; err: string[]; opens: string[] };
  let dir: string;
  let rules: string;
  let grants: string;
  let stated: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gvm-cli-flags-"));
    mkdirSync(join(dir, "vault"));
    const head = [
      `root: ${join(dir, "vault")}`,
      "audit:",
      `  file: ${join(dir, "audit.jsonl")}`,
      `  keyFile: ${join(dir, "audit.key")}`,
      "cloudflare:",
      "  teamDomain: https://example.cloudflareaccess.com",
      "  audience: example-audience",
      "http:",
      `  socket: ${join(dir, "mcp.sock")}`,
      "",
    ].join("\n");
    const access = `principals:\n  owner: { issuer: https://example.cloudflareaccess.com, email: owner@example.com }\nrules:\n  - { id: owner-all, files: { path: ["**"] }, allow: { owner: [list] } }\n`;
    rules = join(dir, "rules.yaml");
    writeFileSync(rules, `${head}${access}`, { mode: 0o600 });
    stated = join(dir, "stated.yaml");
    writeFileSync(stated, `${head}stateDir: ${join(dir, "state")}\n${access}`, { mode: 0o600 });
    grants = join(dir, "grants.yaml");
    writeFileSync(
      grants,
      `${head}grants:\n  - issuer: https://example.cloudflareaccess.com\n    email: owner@example.com\n    tools: ["*"]\n    paths: ["**"]\n`,
      { mode: 0o600 },
    );
  });

  afterEach(() => {
    absentFlags.clear();
    vi.resetModules();
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * Each command through freshly imported modules, so their import runs
   * with `absent` missing; `opens` are the fs/promises opens it made.
   */
  async function commands(absent: readonly string[], list: readonly (readonly string[])[]): Promise<Record<string, Result>> {
    absentFlags.clear();
    for (const name of absent) absentFlags.add(name);
    vi.resetModules();
    const { fsCallsDuring } = await import("./resolver/testing.js");
    const cli = await import("./cli.js");
    const { wiring } = await import("./wiring.js");
    const results: Record<string, Result> = {};
    for (const args of list) {
      const out: string[] = [];
      const err: string[] = [];
      const { result: code, calls } = await fsCallsDuring(() =>
        // A Linux host, so the flag check, not the host check, is what stops the start.
        cli.run(args, { out: (l) => out.push(l), err: (l) => err.push(l) }, { wiring, untilStopped: () => Promise.resolve(), host: { platform: "linux", wsl: "none" } }),
      );
      results[args[0] ?? ""] = { code, out, err, opens: calls.filter((call) => call.startsWith("open ")) };
    }
    return results;
  }

  it("TASK-006 AC-1: without O_NOFOLLOW every module imports, --version, diff and migrate-config run as usual, and serve stops naming the flag before any open of a protected file", async () => {
    const offline = [["--version"], ["diff", "--config", rules], ["migrate-config", "--config", grants]];
    const usual = await commands([], offline);
    const absent = await commands(["O_NOFOLLOW"], [...offline, ["serve", "--config", rules]]);
    for (const [name] of offline) expect(absent[name ?? ""], name).toEqual(usual[name ?? ""]);
    expect(absent["diff"]?.code).toBe(3);
    expect(absent["migrate-config"]?.code).toBe(0);
    // Nothing is opened: the configuration's own read needs the flag, so the audit key and log, the vault and the state are never reached.
    expect(absent["serve"]).toEqual({
      code: 1,
      out: [],
      err: ["serve: open flag O_NOFOLLOW is missing on this platform"],
      opens: [],
    });
  });

  it("TASK-006 AC-1: without O_NOFOLLOW a start with stateDir names the flag, not an unreadable accepted state", async () => {
    mkdirSync(join(dir, "state"), { mode: 0o700 });
    writeFileSync(join(dir, "state", "accepted-rules.json"), "{}\n", { mode: 0o600 });
    const { serve } = await commands(["O_NOFOLLOW"], [["serve", "--config", stated]]);
    expect(serve).toEqual({ code: 1, out: [], err: ["serve: open flag O_NOFOLLOW is missing on this platform"], opens: [] });
  });

  it("TASK-015 AC-1: a start whose stateDir is a link in a folder others may write is refused before the accepted state is read or recorded", async () => {
    const exposed = join(realpathSync(dir), "exposed");
    mkdirSync(exposed);
    chmodSync(exposed, 0o777);
    mkdirSync(join(dir, "elsewhere"), { mode: 0o700 });
    symlinkSync(join(dir, "elsewhere"), join(exposed, "state"));
    const linked = join(dir, "linked.yaml");
    writeFileSync(linked, readFileSync(stated, "utf8").replace(join(dir, "state"), join(exposed, "state")), { mode: 0o600 });
    const { serve, "dry-run": dryRun } = await commands([], [["serve", "--config", linked], ["dry-run", "--config", linked]]);
    for (const result of [serve, dryRun]) {
      expect(result?.code).toBe(1);
      expect(result?.err.join("\n")).toContain(`stateDir: folder ${exposed} on its path is writable by group or other without the sticky bit`);
    }
    expect(existsSync(join(dir, "elsewhere", "accepted-rules.json"))).toBe(false);
  });

  it.skipIf(process.platform !== "linux")(
    "TASK-006 AC-1: without O_NOCTTY, which only file reads need, dry-run stops naming the flag before reading the vault",
    async () => {
      writeFileSync(join(dir, "vault", "a.md"), "a");
      const prev = join(dir, "prev.yaml");
      writeFileSync(prev, readFileSync(rules), { mode: 0o600 });
      const { "dry-run": dryRun } = await commands(["O_NOCTTY"], [["dry-run", "--config", rules, "--prev-config", prev]]);
      expect(dryRun?.code).toBe(1);
      expect(dryRun?.err.at(-1)).toBe("dry-run: open flag O_NOCTTY is missing on this platform");
      expect(dryRun?.opens).toEqual([`open ${rules}`, `open ${prev}`]);
    },
  );
});

describe("TASK-005 AC-1, AC-2, AC-4 (PRD-001.R45): hosts the vault commands refuse", () => {
  const LINUX: Host = { platform: "linux", wsl: "none" };
  const REFUSING: [string, Host, string][] = [
    ["AC-1", { platform: "darwin", wsl: "none" }, 'macOS is not supported until the native addon ships; see README "Platforms"'],
    [
      "AC-2",
      { platform: "win32", wsl: "none" },
      'native Windows is not supported; run the server inside WSL 2 with the vault in the distro\'s own filesystem; see README "Platforms"',
    ],
    ["AC-4", { platform: "linux", wsl: "unknown" }, 'this WSL version is unsupported or unknown; run inside WSL 2 with its stock kernel; see README "Platforms"'],
  ];
  let dir: string;
  let rules: string;
  let grants: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gvm-cli-host-"));
    mkdirSync(join(dir, "vault"));
    const head = [
      `root: ${join(dir, "vault")}`,
      "audit:",
      `  file: ${join(dir, "audit.jsonl")}`,
      `  keyFile: ${join(dir, "audit.key")}`,
      "cloudflare:",
      "  teamDomain: https://example.cloudflareaccess.com",
      "  audience: example-audience",
      "http:",
      `  socket: ${join(dir, "mcp.sock")}`,
      "",
    ].join("\n");
    rules = join(dir, "rules.yaml");
    writeFileSync(
      rules,
      `${head}principals:\n  owner: { issuer: https://example.cloudflareaccess.com, email: owner@example.com }\nrules:\n  - { id: owner-all, files: { path: ["**"] }, allow: { owner: [list] } }\n`,
      { mode: 0o600 },
    );
    grants = join(dir, "grants.yaml");
    writeFileSync(
      grants,
      `${head}grants:\n  - issuer: https://example.cloudflareaccess.com\n    email: owner@example.com\n    tools: ["*"]\n    paths: ["**"]\n`,
      { mode: 0o600 },
    );
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** One command under `host` through the real wiring, with loadConfig spied and every fs/promises lookup recorded. */
  async function under(host: Host, args: readonly string[]) {
    const { fsCallsDuring } = await import("./resolver/testing.js");
    const { wiring } = await import("./wiring.js");
    const loads: string[] = [];
    const spied: Wiring = {
      ...wiring,
      loadConfig: (file) => {
        loads.push(file);
        return wiring.loadConfig(file);
      },
    };
    const out: string[] = [];
    const err: string[] = [];
    const { result: code, calls } = await fsCallsDuring(() =>
      run(args, { out: (l) => out.push(l), err: (l) => err.push(l) }, { wiring: spied, untilStopped: () => Promise.resolve(), host }),
    );
    return { code, out, err, loads, calls };
  }

  const vaultCommands = (): string[][] => [
    ["serve", "--config", rules],
    ["dry-run", "--config", rules],
    ["explain", "--config", rules, "--as", "owner", "--action", "list", "--path", "a.md"],
    ["audit", "--config", rules, "--as", "owner"],
  ];

  it.each(REFUSING)("TASK-005 %s: the four vault commands exit 1 with one line before reading any file", async (_ac, host, line) => {
    for (const args of vaultCommands()) {
      const name = args[0] ?? "";
      expect(await under(host, args), name).toEqual({ code: 1, out: [], err: [`${name}: ${line}`], loads: [], calls: [] });
    }
    expect(existsSync(join(dir, "audit.jsonl"))).toBe(false);
    expect(existsSync(join(dir, "audit.key"))).toBe(false);
  });

  it.each(REFUSING)("TASK-005 %s: --version, diff and migrate-config behave as on Linux", async (_ac, host) => {
    for (const args of [["--version"], ["diff", "--config", rules], ["diff", "--config", grants, rules], ["migrate-config", "--config", grants]]) {
      const linux = await under(LINUX, args);
      expect(await under(host, args), args.join(" ")).toEqual(linux);
    }
    expect((await under(host, ["diff", "--config", rules])).code).toBe(3);
    expect((await under(host, ["migrate-config", "--config", grants])).code).toBe(0);
  });

  it.each(["freebsd", "openbsd", "sunos", "aix"] as const)(
    "TASK-016 AC-1: the four vault commands refuse %s as unsupported before reading any file, the other commands run",
    async (platform) => {
      const host: Host = { platform, wsl: "none" };
      for (const args of vaultCommands()) {
        const name = args[0] ?? "";
        expect(await under(host, args), name).toEqual({
          code: 1,
          out: [],
          err: [`${name}: platform ${platform} is not supported; see README "Platforms"`],
          loads: [],
          calls: [],
        });
      }
      expect(existsSync(join(dir, "audit.jsonl"))).toBe(false);
      expect(existsSync(join(dir, "audit.key"))).toBe(false);
      expect(await under(host, ["diff", "--config", rules])).toEqual(await under(LINUX, ["diff", "--config", rules]));
    },
  );

  it("TASK-012 AC-9 (PRD-001.R64): explain refuses a spelling no vault path has before it reads the configuration or opens the root", async () => {
    const explainArgs = (...operands: string[]): string[] => ["explain", "--config", rules, "--as", "owner", "--action", "move", ...operands];
    for (const [operands, line] of [
      [["--path", "NUL.md", "--to", "b.md"], '--path: "NUL.md" is not a vault path'],
      [["--path", "a.md", "--to", "a:b.md"], '--to: "a:b.md" is not a vault path'],
      [["--path", "../a.md"], '--path: "../a.md" is not a vault path'],
    ] as const) {
      expect(await under(LINUX, explainArgs(...operands)), operands.join(" ")).toEqual({ code: 1, out: [], err: [`explain: ${line}`], loads: [], calls: [] });
    }
  });

  it("TASK-005 AC-4: the stock WSL 2 kernel and native Linux run the vault commands", async () => {
    for (const host of [LINUX, { platform: "linux", wsl: "wsl2" } as const]) {
      const result = await under(host, ["dry-run", "--config", rules]);
      expect(result.loads).toEqual([rules]);
      expect(result.err.some((l) => l.includes("README"))).toBe(false);
    }
  });
});

describe("TASK-006 AC-4, AC-5 (PRD-001.R9, R47): configuration files through the commands", () => {
  const SOCKET_WARNING = "http.socketMode: gives other users access to the socket, which serve refuses; set 0o600, or 0o660 with http.socketGroup for a group";
  const GROUP_WARNING =
    "http.socketGroup: required when http.socketMode gives the group access, so the start can check which group gets it; set socketGroup to the group that may connect (a name or a gid), or set socketMode 0o600";
  let dir: string;
  let rules: string;
  let grants: string;
  let wideRules: string;
  let wideGrants: string;
  let groupRules: string;
  let groupGrants: string;
  let namedGrants: string;
  let namedRules: string;
  let otherGroupRules: string;
  let unknownGroupRules: string;
  let tcpGroupRules: string;
  /** A gid a socket made here cannot get: the folder is not setgid, so it gets the process's own. */
  const egid = process.getegid?.() ?? 0;
  const startCommands = (file: string): string[][] => [
    ["serve", "--config", file],
    ["dry-run", "--config", file],
    ["explain", "--config", file, "--as", "owner", "--action", "list", "--path", "a.md"],
    ["audit", "--config", file, "--as", "owner"],
  ];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gvm-cli-mode-"));
    mkdirSync(join(dir, "vault"));
    const head = (socketMode: string): string =>
      [
        `root: ${join(dir, "vault")}`,
        "audit:",
        `  file: ${join(dir, "audit.jsonl")}`,
        `  keyFile: ${join(dir, "audit.key")}`,
        "cloudflare:",
        "  teamDomain: https://example.cloudflareaccess.com",
        "  audience: example-audience",
        "http:",
        `  socket: ${join(dir, "mcp.sock")}`,
        `  socketMode: ${socketMode}`,
        "",
      ].join("\n");
    const access =
      'principals:\n  owner: { issuer: https://example.cloudflareaccess.com, email: owner@example.com }\nrules:\n  - { id: owner-all, files: { path: ["**"] }, allow: { owner: [list] } }\n';
    const legacy = 'grants:\n  - issuer: https://example.cloudflareaccess.com\n    email: owner@example.com\n    tools: ["*"]\n    paths: ["**"]\n';
    const write = (name: string, text: string, mode: number): string => {
      const path = join(dir, name);
      writeFileSync(path, text, { mode: 0o600 });
      chmodSync(path, mode);
      return path;
    };
    rules = write("rules.yaml", `${head("0o600")}${access}`, 0o664);
    grants = write("grants.yaml", `${head("0o600")}${legacy}`, 0o664);
    wideRules = write("wide-rules.yaml", `${head("0o666")}${access}`, 0o600);
    wideGrants = write("wide-grants.yaml", `${head("0o604")}${legacy}`, 0o600);
    groupRules = write("group-rules.yaml", `${head("0o660")}${access}`, 0o600);
    groupGrants = write("group-grants.yaml", `${head("0o660")}${legacy}`, 0o600);
    namedGrants = write("named-grants.yaml", `${head("0o660\n  socketGroup: cloudflared")}${legacy}`, 0o600);
    namedRules = write("named-rules.yaml", `${head("0o660\n  socketGroup: cloudflared")}${access}`, 0o600);
    otherGroupRules = write("other-group-rules.yaml", `${head(`0o660\n  socketGroup: ${String(egid + 1)}`)}${access}`, 0o600);
    unknownGroupRules = write("unknown-group-rules.yaml", `${head("0o660\n  socketGroup: no-such-group-task-021")}${access}`, 0o600);
    tcpGroupRules = write("tcp-group-rules.yaml", `${head("0o600\n  socketGroup: cloudflared").replace(/^ {2}socket: .*$/mu, "  host: 127.0.0.1\n  port: 8080")}${access}`, 0o600);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function runReal(args: readonly string[]) {
    const { wiring } = await import("./wiring.js");
    const out: string[] = [];
    const err: string[] = [];
    const code = await run([...args], { out: (l) => out.push(l), err: (l) => err.push(l) }, {
      wiring,
      untilStopped: () => Promise.resolve(),
      host: { platform: "linux", wsl: "none" },
    });
    return { code, out, err };
  }

  it("TASK-006 AC-4: serve, dry-run, explain and audit refuse a group-writable configuration with one line naming it and the fix", async () => {
    for (const args of [
      ["serve", "--config", rules],
      ["dry-run", "--config", rules],
      ["explain", "--config", rules, "--as", "owner", "--action", "list", "--path", "a.md"],
      ["audit", "--config", rules, "--as", "owner"],
    ]) {
      const name = args[0] ?? "";
      expect(await runReal(args), name).toEqual({
        code: 1,
        out: [],
        err: [`${name}: invalid configuration:\n${rules} is writable by group or other; set mode 0600`],
      });
    }
    expect(existsSync(join(dir, "audit.key"))).toBe(false);
  });

  it("TASK-006 AC-4: diff and migrate-config read a group-writable configuration as before", async () => {
    expect((await runReal(["diff", "--config", rules])).code).toBe(3);
    expect((await runReal(["diff", "--config", rules, rules])).out).toEqual(["no widenings"]);
    const migrated = await runReal(["migrate-config", "--config", grants]);
    expect([migrated.code, migrated.err]).toEqual([0, []]);
  });

  it("TASK-006 AC-5: serve, dry-run, explain and audit refuse a socket other users may use, as a configuration error", async () => {
    for (const args of [
      ["serve", "--config", wideRules],
      ["dry-run", "--config", wideRules],
      ["explain", "--config", wideRules, "--as", "owner", "--action", "list", "--path", "a.md"],
      ["audit", "--config", wideRules, "--as", "owner"],
    ]) {
      const name = args[0] ?? "";
      // 0o666 gives the group a bit too, with no socketGroup: both problems are reported (TASK-021 AC-2).
      expect(await runReal(args), name).toEqual({ code: 1, out: [], err: [`${name}: invalid configuration:\n${SOCKET_WARNING}\n${GROUP_WARNING}`] });
    }
    expect(existsSync(join(dir, "mcp.sock"))).toBe(false);
  });

  it("TASK-006 AC-5: diff and migrate-config read such a file as before and warn that serve refuses it", async () => {
    const diffed = await runReal(["diff", "--config", wideRules]);
    expect([diffed.code, diffed.err]).toEqual([3, [`warning: ${SOCKET_WARNING}`, `warning: ${GROUP_WARNING}`]]);
    expect(diffed.out.at(-1)).toMatch(/^ack: "[0-9a-f]{64}"$/u);
    expect(await runReal(["diff", "--config", wideRules, wideRules])).toEqual({ code: 0, out: ["no widenings"], err: [`warning: ${SOCKET_WARNING}`, `warning: ${GROUP_WARNING}`] });
    const migrated = await runReal(["migrate-config", "--config", wideGrants]);
    expect([migrated.code, migrated.err]).toEqual([0, [`warning: ${SOCKET_WARNING}`]]);
    expect(migrated.out[0]).toContain("socketMode: 0o604");
  });

  it("TASK-021 AC-4: serve, dry-run, explain and audit refuse a group socket without socketGroup with the same line", async () => {
    for (const args of startCommands(groupRules)) {
      const name = args[0] ?? "";
      expect(await runReal(args), name).toEqual({ code: 1, out: [], err: [`${name}: invalid configuration:\n${GROUP_WARNING}`] });
    }
    expect(existsSync(join(dir, "mcp.sock"))).toBe(false);
    expect(existsSync(join(dir, "audit.key"))).toBe(false);
  });

  it("TASK-021 AC-4: serve, dry-run, explain and audit refuse a socket that would get another group with the same line, naming both groups", async () => {
    const folder = realpathSync(dir);
    const problem = `http.socketGroup: the socket would get group gid ${String(egid)} (the server's group, as its folder ${folder} is not setgid), not gid ${String(egid + 1)}; give the socket's folder that group and the setgid bit (mode 2750), or run the server with that group`;
    for (const args of startCommands(otherGroupRules)) {
      const name = args[0] ?? "";
      expect(await runReal(args), name).toEqual({ code: 1, out: [], err: [`${name}: invalid configuration:\n${problem}`] });
    }
    expect(existsSync(join(dir, "mcp.sock"))).toBe(false);
    expect(existsSync(join(dir, "audit.key"))).toBe(false);
  });

  it("TASK-021 AC-4: serve, dry-run, explain and audit refuse a group name that does not resolve with the same line", async () => {
    const lines = new Set<string>();
    for (const args of startCommands(unknownGroupRules)) {
      const name = args[0] ?? "";
      const result = await runReal(args);
      expect([result.code, result.out, result.err.length], name).toEqual([1, [], 1]);
      expect(result.err[0]?.startsWith(`${name}: invalid configuration:\nhttp.socketGroup: `), name).toBe(true);
      lines.add((result.err[0] ?? "").slice(name.length));
    }
    expect([...lines]).toHaveLength(1);
    // A host without getent (this suite also runs on macOS) cannot say the group is unknown; it says the lookup is.
    expect([...lines][0]).toMatch(/the system's group database \(getent group\) has no group no-such-group-task-021|cannot look up group no-such-group-task-021: no getent at /u);
    expect(existsSync(join(dir, "audit.key"))).toBe(false);
  });

  it("TASK-021 AC-4: diff and migrate-config read a group socket without socketGroup as before and warn that serve refuses it", async () => {
    const diffed = await runReal(["diff", "--config", groupRules]);
    expect([diffed.code, diffed.err]).toEqual([3, [`warning: ${GROUP_WARNING}`]]);
    expect(await runReal(["diff", "--config", groupRules, groupRules])).toEqual({ code: 0, out: ["no widenings"], err: [`warning: ${GROUP_WARNING}`] });
    const migrated = await runReal(["migrate-config", "--config", groupGrants]);
    expect([migrated.code, migrated.err]).toEqual([0, [`warning: ${GROUP_WARNING}`]]);
  });

  it("TASK-021 AC-4: diff and migrate-config read socketGroup like the other http keys: no lookup, no warning, kept as written, no widening", async () => {
    const migrated = await runReal(["migrate-config", "--config", namedGrants]);
    expect([migrated.code, migrated.err]).toEqual([0, []]);
    expect(migrated.out[0]).toContain("socketMode: 0o660\n  socketGroup: cloudflared");
    expect(await runReal(["diff", "--config", groupRules, namedRules])).toEqual({ code: 0, out: ["no widenings"], err: [] });
    expect(await runReal(["diff", "--config", namedRules, groupRules])).toEqual({ code: 0, out: ["no widenings"], err: [`warning: ${GROUP_WARNING}`] });
  });

  it("TASK-021 AC-1: every command refuses socketGroup with TCP listening", async () => {
    const problem = "http.socketGroup: applies only to http.socket; remove it, or listen on a socket";
    for (const args of [...startCommands(tcpGroupRules), ["diff", "--config", tcpGroupRules]]) {
      const name = args[0] ?? "";
      expect(await runReal(args), name).toEqual({ code: 1, out: [], err: [`${name}: invalid configuration:\n${problem}`] });
    }
  });
});
