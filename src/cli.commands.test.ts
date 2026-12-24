import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "./contracts.js";
import { run, WIDENED } from "./cli.js";
import { ACCEPTED_FILE, acceptedOf } from "./config/accepted.js";
import { DEFAULT_BOUNDS, DEFAULT_TYPES, type DescriptorStat, loadConfig, parseConfig } from "./config/config.js";
import { CONVERTED_WARNING, migrateGrants } from "./config/migrate.js";
import { normalizeRules } from "./policy/diff.js";
import { uploadExtensions } from "./upload/types.js";
import type { Wiring } from "./wiring.js";

const NO_BASELINE = "no stateDir, so a widening could not be checked; set stateDir, or pass --prev-config with the last accepted configuration";

const head = `root: /srv/vault
audit:
  file: /var/lib/gummy/audit.jsonl
  keyFile: /etc/gummy/audit.key
cloudflare:
  teamDomain: https://example.cloudflareaccess.com
  audience: example-audience
`;

const principals = `principals:
  owner: { issuer: https://example.cloudflareaccess.com, email: owner@example.com }
  bot: { issuer: https://example.cloudflareaccess.com, subject: bot-1 }
`;

/** Owner reads everything except a limited folder; the bot lists only. */
const narrow = `${principals}rules:
  - { id: owner-all, files: { path: ["**"] }, allow: { owner: ["*"] } }
  - { id: bot-list, files: { path: ["**"] }, allow: { bot: [list] } }
  - { id: private-ro, files: { path: ["private/"] }, limit: { owner: [list, read] } }
`;

/** `narrow` without the limit: a widening. */
const wide = `${principals}rules:
  - { id: owner-all, files: { path: ["**"] }, allow: { owner: ["*"] } }
  - { id: bot-list, files: { path: ["**"] }, allow: { bot: [list] } }
`;

/** `narrow` with a deny added: a narrowing. */
const narrower = `${narrow}  - { id: bot-no-list, files: { path: ["secret/"] }, deny: { bot: [list] } }
`;

const grants = `grants:
  - issuer: https://example.cloudflareaccess.com
    email: owner@example.com
    tools: ["*"]
    paths: ["**", "!private/"]
`;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gvm-cli-cmd-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function file(name: string, text: string): string {
  const path = join(dir, name);
  writeFileSync(path, text, { mode: 0o600 });
  return path;
}

function configText(rules: string, extra = ""): string {
  return `${head}http:\n  socket: ${join(dir, "mcp.sock")}\n${extra}${rules}`;
}

async function capture(args: string[], deps?: Parameters<typeof run>[2]) {
  const out: string[] = [];
  const err: string[] = [];
  // The vault commands judge a Linux host, so these run on any development machine.
  const code = await run(args, { out: (l) => out.push(l), err: (l) => err.push(l) }, deps && { host: { platform: "linux", wsl: "none" }, ...deps });
  return { code, out, err };
}

const MV_REFUSAL = "writes need GNU coreutils mv with --update=none-fail and --no-copy (9.5 or later)";

interface Fake {
  readonly wiring: Wiring;
  readonly calls: string[];
}

/** Wiring that loads the given text as the configuration and serves nothing. */
function fake(text: string, options: { toolsFail?: boolean; mvFails?: boolean } = {}): Fake {
  const calls: string[] = [];
  const config: Config = parseConfig(text);
  const wiring: Wiring = {
    loadConfig: () => Promise.resolve(config),
    audit: () => {
      calls.push("audit");
      return Promise.resolve({
        append: () => Promise.resolve(),
        hashPath: () => "h",
        failed: false,
        close: () => Promise.resolve(),
      });
    },
    tools: () => {
      calls.push("tools");
      if (options.toolsFail === true) return Promise.reject(new Error("probe failed"));
      return Promise.resolve({
        tools: {
          list: () => Promise.reject(new Error("unused")),
          search: () => Promise.reject(new Error("unused")),
          read: () => Promise.reject(new Error("unused")),
          invalid: () => Promise.reject(new Error("unused")),
        },
        close: () => Promise.resolve(),
      });
    },
    authenticate: () => () => Promise.resolve({ ok: false, reason: "missing-assertion" }),
    checkWrites: () => (options.mvFails === true ? Promise.reject(new Error(MV_REFUSAL)) : Promise.resolve()),
    dryRun: () => Promise.resolve({ servable: ["a.md"], denied: {} }),
    inspect: () => Promise.reject(new Error("unused")),
  };
  return { wiring, calls };
}

async function serve(text: string, extraArgs: string[] = [], options: { toolsFail?: boolean; mvFails?: boolean } = {}) {
  const { wiring, calls } = fake(text, options);
  const result = await capture(["serve", "--config", "c.yaml", ...extraArgs], { wiring, untilStopped: () => Promise.resolve() });
  return { ...result, calls };
}

function hashOf(lines: readonly string[]): string {
  const line = [...lines].reverse().find((l) => /ack: "[0-9a-f]{64}"$/u.test(l));
  if (line === undefined) throw new Error(`no ack in ${lines.join("\n")}`);
  return line.slice(-65, -1);
}

/** The first start with a fresh stateDir: refused, then started with the ack it printed. */
async function accept(rules: string, extra: string): Promise<void> {
  const first = await serve(configText(rules, extra));
  expect(first.code).toBe(WIDENED);
  expect((await serve(configText(rules, `${extra}ack: "${hashOf(first.err)}"\n`))).code).toBe(0);
}

/** The accepted state a start records for `rules` under `head`. */
function recordedFor(rules: string): unknown {
  return {
    ...normalizeRules(parseConfig(configText(rules)).accessSource),
    writes: false,
    root: "/srv/vault",
    types: DEFAULT_TYPES,
    uploads: [...uploadExtensions(DEFAULT_TYPES, undefined)].sort(),
    fileBytes: DEFAULT_BOUNDS.fileBytes,
    uploadBytes: Math.min(DEFAULT_BOUNDS.uploadBytes, DEFAULT_BOUNDS.fileBytes),
    responseBytes: DEFAULT_BOUNDS.responseBytes,
    requestBytes: DEFAULT_BOUNDS.requestBytes,
    origins: [],
    cloudflare: { teamDomain: "https://example.cloudflareaccess.com", audience: "example-audience" },
  };
}

const FIRST_REFUSAL =
  /^serve: stateDir holds no accepted configuration, so every allow and setting widens; review them \(diff --config <file>\) and set ack: "[0-9a-f]{64}"$/u;

describe("PRD-001.R64: diff command (AC-10)", () => {
  it("PRD-001.R64: prints each widening and the ack hash, exit 3", async () => {
    const result = await capture(["diff", "--config", file("old.yaml", configText(narrow)), file("new.yaml", configText(wide))]);
    expect(result.code).toBe(WIDENED);
    expect(result.out[0]).toBe('limit-removed: limit "private-ro" removed');
    expect(result.out.at(-1)).toMatch(/^ack: "[0-9a-f]{64}"$/u);
    expect(result.err).toEqual([]);
  });

  it("PRD-001.R64: exit 0 when nothing widens", async () => {
    const result = await capture(["diff", "--config", file("old.yaml", configText(narrow)), file("new.yaml", configText(narrower))]);
    expect(result).toEqual({ code: 0, out: ["no widenings"], err: [] });
  });

  it("PRD-001.R64: compares a 0.1 file with its converted rules, and does not need the root to exist", async () => {
    const result = await capture(["diff", "--config", file("old.yaml", configText(grants)), file("new.yaml", configText(grants))]);
    expect(result.code).toBe(0);
  });

  it("PRD-001.R64: an invalid file is an error, exit 1", async () => {
    const result = await capture(["diff", "--config", file("old.yaml", "root: x\n"), file("new.yaml", configText(wide))]);
    expect(result.code).toBe(1);
    expect(result.err[0]).toMatch(/^diff: invalid configuration/u);
  });
});

describe("PRD-001.R30: migrate-config command (AC-12)", () => {
  it("PRD-001.R30: prints only the converted file, which loads without the conversion warning and decides the same", async () => {
    const text = `# vault config\n${configText(grants)}`;
    const result = await capture(["migrate-config", "--config", file("old.yaml", text)]);
    expect(result.code).toBe(0);
    expect(result.err).toEqual([]);
    expect(result.out).toHaveLength(1);
    const output = result.out[0] ?? "";
    expect(output).toContain("# vault config");
    expect(output).not.toContain("grants:");
    const migrated = parseConfig(output);
    const original = parseConfig(text);
    expect(migrated.warnings).not.toContain(CONVERTED_WARNING);
    expect(original.warnings).toContain(CONVERTED_WARNING);
    const converted = migrateGrants(original.legacyGrants ?? []);
    if (!converted.ok) throw new Error("conversion failed");
    expect(migrated.accessSource).toEqual(converted.rules);
    expect(migrated.http).toEqual(original.http);
  });

  it("ADR-003 codex F26 (PRD-001.R30, R65): the converted file keeps uploads off, as the 0.1 file had them", async () => {
    const result = await capture(["migrate-config", "--config", file("old.yaml", configText(grants))]);
    expect(result.code).toBe(0);
    expect(result.out[0]).toContain("uploadTypes: []");
    expect(parseConfig(result.out[0] ?? "").uploadTypes).toEqual([]);
  });

  it("PRD-001.R30: refuses a file already in the rules format", async () => {
    const result = await capture(["migrate-config", "--config", file("new.yaml", configText(narrow))]);
    expect(result.code).toBe(1);
    expect(result.out).toEqual([]);
    expect(result.err[0]).toMatch(/^migrate-config: grants: absent/u);
  });
});

describe("PRD-001.R64: start warnings and ack (AC-11, AC-15, AC-20)", () => {
  it("ADR-003 AC-15: prints every load warning to stderr", async () => {
    const result = await serve(configText(grants, `stateDir: ${join(dir, "state")}\n`));
    expect(result.code).toBe(WIDENED);
    expect(result.err[0]).toBe(`warning: ${CONVERTED_WARNING}`);
  });

  it("TASK-043 AC-1: every example configuration sets stateDir, so it can start", () => {
    const examples = new URL("../examples/", import.meta.url);
    const names = readdirSync(examples).filter((name) => name.endsWith(".yaml"));
    expect(names).toContain("uploads.example.yaml");
    for (const name of names) expect(parseConfig(readFileSync(new URL(name, examples), "utf8")).stateDir, name).toBeDefined();
  });

  it("TASK-043 AC-1: with neither stateDir nor --prev-config, serve refuses before the audit log and dry-run refuses alike", async () => {
    const result = await serve(configText(narrow));
    expect([result.code, result.err, result.calls]).toEqual([1, [`serve: ${NO_BASELINE}`], []]);
    const { wiring } = fake(configText(narrow));
    const dry = await capture(["dry-run", "--config", "c.yaml"], { wiring, untilStopped: () => Promise.resolve() });
    expect([dry.code, dry.out, dry.err]).toEqual([1, [], [`dry-run: ${NO_BASELINE}`]]);
  });

  it("PRD-001.R64: an acked first start records the normalized configuration, folder 0700 and file 0600", async () => {
    const state = join(dir, "state");
    const result = await serve(configText(narrow, `stateDir: ${state}\n`));
    expect(result.code).toBe(WIDENED);
    expect(existsSync(state)).toBe(false);
    expect((await serve(configText(narrow, `stateDir: ${state}\nack: "${hashOf(result.err)}"\n`))).code).toBe(0);
    const path = join(state, ACCEPTED_FILE);
    expect(statSync(state).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(state)).toEqual([ACCEPTED_FILE]);
    const recorded: unknown = JSON.parse(readFileSync(path, "utf8"));
    expect(recorded).toEqual(recordedFor(narrow));
  });

  it("PRD-001.R64: a widening start without the ack refuses before listening and records nothing", async () => {
    const state = join(dir, "state");
    const extra = `stateDir: ${state}\n`;
    await accept(narrow, extra);
    const before = readFileSync(join(state, ACCEPTED_FILE), "utf8");
    const result = await serve(configText(wide, extra));
    expect(result.code).toBe(WIDENED);
    expect(result.calls).toEqual([]);
    expect(result.err).toContain('widening limit-removed: limit "private-ro" removed');
    expect(result.err.at(-1)).toMatch(/^serve: the configuration widens the last accepted one; review the widenings and set ack: "[0-9a-f]{64}"$/u);
    expect(readFileSync(join(state, ACCEPTED_FILE), "utf8")).toBe(before);

    const wrong = await serve(configText(wide, `${extra}ack: "${"0".repeat(64)}"\n`));
    expect(wrong.code).toBe(WIDENED);

    const acked = await serve(configText(wide, `${extra}ack: "${hashOf(result.err)}"\n`));
    expect(acked.code).toBe(0);
    expect(JSON.parse(readFileSync(join(state, ACCEPTED_FILE), "utf8"))).toEqual(recordedFor(wide));
    // The acked rules are now the baseline: the same file starts again, and the stale ack is harmless.
    expect((await serve(configText(wide, extra))).code).toBe(0);
  });

  it("ADR-003 fix A2 R3 (PRD-001.R64): a raised responseBytes widens, and the ack that accepted the old bound is not reused", async () => {
    const state = join(dir, "state");
    const extra = `stateDir: ${state}\n`;
    const bounds = (bytes: number): string => `bounds:\n  fileBytes: 10485760\n  responseBytes: ${String(bytes)}\n`;
    const first = await serve(configText(narrow, `${extra}${bounds(1_048_576)}`));
    const ack = hashOf(first.err);
    expect((await serve(configText(narrow, `${extra}${bounds(1_048_576)}ack: "${ack}"\n`))).code).toBe(0);
    const raised = await serve(configText(narrow, `${extra}${bounds(10_485_760)}ack: "${ack}"\n`));
    expect(raised.code).toBe(WIDENED);
    expect(raised.err).toContain("widening response-bytes-raised: responseBytes 1048576 is now 10485760");
    expect(raised.calls).toEqual([]);
  });

  it("PRD-001.R64: the ack equals the hash diff prints", async () => {
    const state = join(dir, "state");
    const extra = `stateDir: ${state}\n`;
    await accept(narrow, extra);
    const refused = await serve(configText(wide, extra));
    const printed = await capture(["diff", "--config", file("old.yaml", configText(narrow)), file("new.yaml", configText(wide, extra))]);
    expect(hashOf(printed.out)).toBe(hashOf(refused.err));
  });

  it("ADR-003 AC-20: a start that does not widen needs no ack and records the new rules", async () => {
    const state = join(dir, "state");
    const extra = `stateDir: ${state}\n`;
    await accept(narrow, extra);
    const result = await serve(configText(narrower, extra));
    expect(result.code).toBe(0);
    expect(JSON.parse(readFileSync(join(state, ACCEPTED_FILE), "utf8"))).toEqual(recordedFor(narrower));
  });

  it("PRD-001.R64: a start that fails before listening records nothing", async () => {
    const state = join(dir, "state");
    const ack = hashOf((await serve(configText(narrow, `stateDir: ${state}\n`))).err);
    const result = await serve(configText(narrow, `stateDir: ${state}\nack: "${ack}"\n`), [], { toolsFail: true });
    expect(result.code).toBe(1);
    expect(existsSync(join(state, ACCEPTED_FILE))).toBe(false);
  });

  it("PRD-001.R64: an unreadable accepted state refuses the start", async () => {
    const state = join(dir, "state");
    await accept(narrow, `stateDir: ${state}\n`);
    writeFileSync(join(state, ACCEPTED_FILE), "{");
    const result = await serve(configText(narrow, `stateDir: ${state}\n`));
    expect(result.code).toBe(1);
    expect(result.err.at(-1)).toMatch(/accepted-rules\.json: not JSON$/u);
    writeFileSync(join(state, ACCEPTED_FILE), '{"rules":[]}');
    expect((await serve(configText(narrow, `stateDir: ${state}\n`))).err.at(-1)).toMatch(/not a valid accepted configuration$/u);
    // Roles and selectors may be absent, as in a configuration.
    const rest = { ...(recordedFor(narrow) as Record<string, unknown>) };
    delete rest.roles;
    delete rest.selectors;
    writeFileSync(join(state, ACCEPTED_FILE), JSON.stringify(rest));
    expect((await serve(configText(narrow, `stateDir: ${state}\n`))).code).toBe(0);
  });

  it("TASK-042 AC-2: a \"?\" 0.4 recorded in a limit is replaced under an ack, without resetting the state", async () => {
    const state = join(dir, "state");
    const extra = `stateDir: ${state}\n`;
    const limited = (glob: string): string => `${narrow}  - id: drafts\n    files: { name: ["${glob}"] }\n    limit: {}\n`;
    await accept(limited("draft-*.md"), extra);
    const path = join(state, ACCEPTED_FILE);
    writeFileSync(path, readFileSync(path, "utf8").replace("draft-*.md", "draft-?.md"));
    const changed = await serve(configText(limited("draft-*.md"), extra));
    expect(changed.code).toBe(WIDENED);
    expect(changed.err.filter((line) => line.startsWith("widening "))).toEqual([expect.stringContaining("limit-selector-changed")]);
    expect((await serve(configText(limited("draft-*.md"), `${extra}ack: "${hashOf(changed.err)}"\n`))).code).toBe(0);
    expect(readFileSync(path, "utf8")).not.toContain("?");
  });

  it("ADR-003 AC-20: without stateDir, --prev-config compares with that file and records nothing", async () => {
    // The placement check stats the root, so it must exist, as it does after loadConfig.
    const vault = join(realpathSync(dir), "vault");
    mkdirSync(vault);
    const own = (text: string): string => text.replace("root: /srv/vault", `root: ${vault}`);
    const prev = file("prev.yaml", own(configText(narrow)));
    const refused = await serve(own(configText(wide)), ["--prev-config", prev]);
    expect(refused.code).toBe(WIDENED);
    const acked = await serve(own(configText(wide, `ack: "${hashOf(refused.err)}"\n`)), ["--prev-config", prev]);
    expect(acked.code).toBe(0);
    expect((await serve(own(configText(narrower)), ["--prev-config", prev])).code).toBe(0);
  });

  it("ADR-003 fix A2 R4b (PRD-001.R64): --prev-config inside the root is refused, also through a symlink", async () => {
    const vault = join(realpathSync(dir), "vault");
    // 0755 under any umask: --prev-config's folder may not be group-writable (TASK-006 AC-4).
    mkdirSync(vault, { mode: 0o755 });
    const own = (text: string): string => text.replace("root: /srv/vault", `root: ${vault}`);
    const inside = join(vault, "prev.yaml");
    writeFileSync(inside, own(configText(wide)), { mode: 0o600 });
    symlinkSync(vault, join(dir, "alias"));
    for (const prev of [inside, join(dir, "alias", "prev.yaml")]) {
      const result = await serve(own(configText(wide)), ["--prev-config", prev]);
      expect([result.code, result.err.at(-1)]).toEqual([1, "serve: --prev-config: must be outside root"]);
      expect(result.calls).toEqual([]);
    }
    // A symlink as the last component is refused before the placement check (TASK-006 AC-4).
    const link = join(dir, "link.yaml");
    symlinkSync(inside, link);
    const linked = await serve(own(configText(wide)), ["--prev-config", link]);
    expect([linked.code, linked.err.at(-1), linked.calls]).toEqual([1, `serve: invalid configuration:\n${link} is a symbolic link; give the path of the file itself`, []]);
    expect((await serve(own(configText(wide)), ["--prev-config", file("prev.yaml", own(configText(wide)))])).code).toBe(0);
  });

  it("TASK-005 AC-5 (PRD-001.R47): --prev-config under a second spelling of the root is refused", async () => {
    const vault = join(realpathSync(dir), "vault");
    const other = join(realpathSync(dir), "spelling");
    mkdirSync(vault);
    mkdirSync(other, { mode: 0o755 });
    const text = configText(wide).replace("root: /srv/vault", `root: ${vault}`);
    const prev = join(other, "prev.yaml");
    writeFileSync(prev, text, { mode: 0o600 });
    // spelling stands for another spelling of the root (other case, bind mount).
    const rootId = statSync(vault, { bigint: true });
    const identityOf = (path: string) => (path === other ? Promise.resolve(rootId) : stat(path, { bigint: true }));
    const args = ["serve", "--config", "c.yaml", "--prev-config", prev];
    const refused = fake(text);
    const result = await capture(args, { wiring: refused.wiring, untilStopped: () => Promise.resolve(), identityOf });
    expect([result.code, result.err.at(-1)]).toEqual([1, "serve: --prev-config: must be outside root"]);
    expect(refused.calls).toEqual([]);
    expect((await capture(args, { wiring: fake(text).wiring, untilStopped: () => Promise.resolve() })).code).toBe(0);
  });

  it("PRD-001.R64: --prev-config is refused when the configuration sets stateDir", async () => {
    const result = await serve(configText(narrow, `stateDir: ${join(dir, "state")}\n`), ["--prev-config", file("p.yaml", configText(narrow))]);
    expect(result.code).toBe(1);
    expect(result.err.at(-1)).toBe("serve: --prev-config: not used when the configuration sets stateDir");
  });
});

describe("TASK-016 AC-3: dry-run keeps serve's order", () => {
  it("TASK-016 AC-3: a pending widening and a missing mv report the widenings and the ack hash first, then exit 1 with the mv refusal", async () => {
    const text = configText(narrow, `stateDir: ${join(dir, "state")}\nwrites: true\n`);
    const { wiring } = fake(text, { mvFails: true });
    const result = await capture(["dry-run", "--config", "c.yaml"], { wiring, untilStopped: () => Promise.resolve() });
    expect(result.code).toBe(1);
    expect(result.out.at(-1)).toMatch(/^start would refuse: set ack: "[0-9a-f]{64}"$/u);
    expect(result.out.some((line) => line.startsWith("widening "))).toBe(true);
    expect(result.err.at(-1)).toBe(`dry-run: ${MV_REFUSAL}`);
  });
});

describe("PRD-001.R64: dry-run reports warnings and the ack verdict", () => {
  async function dryRun(text: string) {
    const { wiring } = fake(text);
    return capture(["dry-run", "--config", "c.yaml"], { wiring, untilStopped: () => Promise.resolve() });
  }

  it("PRD-001.R64: says whether start would refuse, and records nothing", async () => {
    const state = join(dir, "state");
    const extra = `stateDir: ${state}\n`;
    const first = await dryRun(configText(narrow, extra));
    expect(first.code).toBe(0);
    expect(first.out[0]).toBe("a.md");
    expect(first.out.at(-1)).toMatch(/^start would refuse: set ack: "[0-9a-f]{64}"$/u);
    expect(existsSync(join(state, ACCEPTED_FILE))).toBe(false);
    await accept(narrow, extra);
    const widened = await dryRun(configText(wide, extra));
    expect(widened.out).toContain('widening limit-removed: limit "private-ro" removed');
    expect(widened.out.at(-1)).toMatch(/^start would refuse: set ack: "[0-9a-f]{64}"$/u);
    expect((await dryRun(configText(narrower, extra))).out.at(-1)).toBe("start would accept the access rules");
  });

  it("ADR-003 AC-15: prints load warnings", async () => {
    const result = await dryRun(configText(grants, `stateDir: ${join(dir, "state")}\n`));
    expect(result.err).toEqual([`warning: ${CONVERTED_WARNING}`]);
  });
});

describe("ADR-003 review2: settings widen, and a missing accepted state needs an ack", () => {
  const teamDomain = "teamDomain: https://example.cloudflareaccess.com";

  it("ADR-003 review2 F3 (PRD-001.R64): diff lists writes on, a root, type, team domain or audience change", async () => {
    const old = configText(narrow, "types:\n  md: text/markdown\n");
    const cases: readonly (readonly [string, string])[] = [
      [old.replace("types:", "writes: true\ntypes:"), "writes-enabled: writes turned on"],
      [old.replace("root: /srv/vault", "root: /srv"), 'root-changed: root "/srv/vault" is now "/srv"'],
      [old.replace("md: text/markdown", "md: text/markdown\n  env: text/plain"), 'type-added: type "env" served as text/plain'],
      [old.replace("md: text/markdown", "md: text/plain"), 'type-changed: type "md" served as text/plain, was text/markdown'],
      [
        old.replace(teamDomain, "teamDomain: https://other.cloudflareaccess.com"),
        'team-domain-changed: cloudflare.teamDomain "https://example.cloudflareaccess.com" is now "https://other.cloudflareaccess.com"',
      ],
      [old.replace("audience: example-audience", "audience: other-audience"), 'audience-changed: cloudflare.audience "example-audience" is now "other-audience"'],
    ];
    for (const [text, widening] of cases) {
      const result = await capture(["diff", "--config", file("old.yaml", old), file("new.yaml", text)]);
      expect([result.code, result.out.slice(0, -1)]).toEqual([WIDENED, [widening]]);
    }
  });

  it("ADR-003 review2 F3 (PRD-001.R64): writes off and a type removed do not widen", async () => {
    const old = configText(narrow, "writes: true\ntypes:\n  md: text/markdown\n  txt: text/plain\n");
    const now = old.replace("writes: true", "writes: false").replace("  txt: text/plain\n", "");
    expect(await capture(["diff", "--config", file("old.yaml", old), file("new.yaml", now)])).toEqual({ code: 0, out: ["no widenings"], err: [] });
  });

  it("ADR-003 review2 F3 (PRD-001.R64): a start turning writes on needs its ack, and the state records it", async () => {
    const state = join(dir, "state");
    const extra = `stateDir: ${state}\n`;
    await accept(narrow, extra);
    const refused = await serve(configText(narrow, `${extra}writes: true\n`));
    expect(refused.code).toBe(WIDENED);
    expect(refused.err).toContain("widening writes-enabled: writes turned on");
    const acked = await serve(configText(narrow, `${extra}writes: true\nack: "${hashOf(refused.err)}"\n`));
    expect(acked.code).toBe(0);
    expect(JSON.parse(readFileSync(join(state, ACCEPTED_FILE), "utf8"))).toEqual({ ...(recordedFor(narrow) as object), writes: true });
  });

  it("ADR-003 review2 F4 (PRD-001.R64): a fresh stateDir refuses until the ack diff prints against an empty configuration", async () => {
    const state = join(dir, "state");
    const text = configText(narrow, `stateDir: ${state}\n`);
    const refused = await serve(text);
    expect(refused.code).toBe(WIDENED);
    expect(refused.calls).toEqual([]);
    expect(refused.err).toContain('widening allow-added: allow "owner-all" grants list, search, read, create, edit, move, delete for owner');
    expect(refused.err).toContain('widening root-changed: root "" is now "/srv/vault"');
    expect(refused.err.at(-1)).toMatch(FIRST_REFUSAL);
    expect(existsSync(join(state, ACCEPTED_FILE))).toBe(false);
    const printed = await capture(["diff", "--config", file("new.yaml", text)]);
    expect(printed.code).toBe(WIDENED);
    expect(printed.out.slice(0, -1)).toEqual(refused.err.filter((l) => l.startsWith("widening ")).map((l) => l.slice("widening ".length)));
    expect(hashOf(printed.out)).toBe(hashOf(refused.err));
    expect((await serve(configText(narrow, `stateDir: ${state}\nack: "${hashOf(printed.out)}"\n`))).code).toBe(0);
  });

  it("ADR-003 review2 F4 (PRD-001.R64): a deleted accepted file or a repointed stateDir needs the ack again", async () => {
    const state = join(dir, "state");
    await accept(wide, `stateDir: ${state}\n`);
    rmSync(join(state, ACCEPTED_FILE));
    const lost = await serve(configText(wide, `stateDir: ${state}\n`));
    expect([lost.code, lost.err.at(-1)]).toEqual([WIDENED, expect.stringMatching(FIRST_REFUSAL)]);
    const repointed = await serve(configText(wide, `stateDir: ${join(dir, "other")}\n`));
    expect([repointed.code, repointed.err.at(-1)]).toEqual([WIDENED, expect.stringMatching(FIRST_REFUSAL)]);
  });

  it("ADR-003 review2 F4 (PRD-001.R64): diff with one file is documented in the usage", async () => {
    const result = await capture(["diff"]);
    expect(result.code).toBe(2);
    expect(result.err.join("\n")).toContain("diff --config [<old>] <new>");
  });
});

describe("PRD-001.R64 review: the upload set", () => {
  it("PRD-001.R64 review: an extension newly uploadable widens, and the ack covers it", async () => {
    const state = join(dir, "state");
    const extra = `stateDir: ${state}\n`;
    await accept(narrow, `${extra}uploadTypes: [png]\n`);
    const result = await serve(configText(narrow, extra));
    expect(result.code).toBe(WIDENED);
    expect(result.err).toContain('widening upload-type-added: type "pdf" uploadable from bytes');
    expect(result.err.join("\n")).not.toContain('type "png" uploadable');
    const acked = await serve(configText(narrow, `${extra}ack: "${hashOf(result.err)}"\n`));
    expect(acked.code).toBe(0);
    expect(JSON.parse(readFileSync(join(state, ACCEPTED_FILE), "utf8"))).toEqual(recordedFor(narrow));
    // Narrowing the set back needs no ack.
    expect((await serve(configText(narrow, `${extra}uploadTypes: []\n`))).code).toBe(0);
  });

  it("PRD-001.R64 review: a state recorded before uploads has no upload set, so the first start with uploads asks for an ack", async () => {
    const state = join(dir, "state");
    const extra = `stateDir: ${state}\n`;
    await accept(narrow, extra);
    const legacy = { ...(recordedFor(narrow) as Record<string, unknown>) };
    delete legacy.uploads;
    writeFileSync(join(state, ACCEPTED_FILE), JSON.stringify(legacy));
    const result = await serve(configText(narrow, extra));
    expect(result.code).toBe(WIDENED);
    expect(result.err).toContain('widening upload-type-added: type "png" uploadable from bytes');
    expect((await serve(configText(narrow, `${extra}uploadTypes: []\n`))).code).toBe(0);
  });

  it("PRD-001.R64 review: the diff command reports the upload set", async () => {
    const printed = await capture(["diff", "--config", file("old.yaml", configText(narrow, "uploadTypes: []\n")), file("new.yaml", configText(narrow, "uploadTypes: [pdf]\n"))]);
    expect(printed.code).toBe(WIDENED);
    expect(printed.out).toContain('upload-type-added: type "pdf" uploadable from bytes');
  });

  it("PRD-001.R64 review: the accepted upload set is the effective one, sorted", () => {
    const config = parseConfig(configText(narrow, "uploadTypes: [webp, pdf, png]\n"));
    expect(acceptedOf(config).uploads).toEqual(["pdf", "png", "webp"]);
  });
});

describe("ADR-003 codex F13: a failed start keeps the accepted state", () => {
  it("ADR-003 codex F13 (PRD-001.R64): a start whose bind fails records nothing, so the last working configuration restarts without an ack", async () => {
    const state = join(dir, "state");
    const extra = `stateDir: ${state}\n`;
    await accept(narrow, extra);
    const before = readFileSync(join(state, ACCEPTED_FILE), "utf8");
    // A narrowing needs no ack, but its socket cannot be bound.
    const unbindable = configText(narrower, extra).replace(join(dir, "mcp.sock"), join(dir, "missing", "mcp.sock"));
    const failed = await serve(unbindable);
    expect(failed.code).toBe(1);
    expect(readFileSync(join(state, ACCEPTED_FILE), "utf8")).toBe(before);
    expect((await serve(configText(narrow, extra))).code).toBe(0);
  });
});

describe("TASK-006 AC-4 (PRD-001.R9, R47): --prev-config's owner and mode", () => {
  let vault: string;
  let config: string;
  beforeEach(() => {
    vault = join(realpathSync(dir), "vault");
    mkdirSync(vault);
    config = configText(wide).replace("root: /srv/vault", `root: ${vault}`);
  });

  /** `serve` with `prev` as --prev-config, the descriptor stat `ownerStat` when given. */
  async function serveWith(prev: string, ownerStat?: DescriptorStat) {
    const { wiring, calls } = fake(config);
    const result = await capture(["serve", "--config", "c.yaml", "--prev-config", prev], {
      wiring,
      untilStopped: () => Promise.resolve(),
      ...(ownerStat === undefined ? {} : { ownerStat }),
    });
    return { ...result, calls };
  }

  it.each([0o664, 0o646].map((m) => [m.toString(8), m] as const))("TASK-006 AC-4: a --prev-config file with mode %s is refused before the start, naming the file and the fix", async (_octal, mode) => {
    const prev = file("prev.yaml", config);
    chmodSync(prev, mode);
    const result = await serveWith(prev);
    expect([result.code, result.out, result.err, result.calls]).toEqual([
      1,
      [],
      [`serve: invalid configuration:\n${prev} is writable by group or other; set mode 0600`],
      [],
    ]);
  });

  it.each([0o600, 0o644].map((m) => [m.toString(8), m] as const))("TASK-006 AC-4: a --prev-config file with mode %s is compared", async (_octal, mode) => {
    const prev = file("prev.yaml", config);
    chmodSync(prev, mode);
    expect((await serveWith(prev)).code).toBe(0);
  });

  it("TASK-006 AC-4: a --prev-config file another user owns, or root, is refused, checked on its descriptor", async () => {
    const prev = file("prev.yaml", config);
    chmodSync(prev, 0o600);
    const me = process.getuid?.() ?? 0;
    const ownedBy =
      (uid: number): DescriptorStat =>
      async (handle) =>
        Object.assign(await handle.stat(), { uid });
    const line = `serve: invalid configuration:\n${prev} is not owned by the server's user; chown it to that user`;
    for (const uid of me === 0 ? [1] : [me + 1, 0]) {
      const result = await serveWith(prev, ownedBy(uid));
      expect([result.code, result.err, result.calls], String(uid)).toEqual([1, [line], []]);
    }
    expect((await serveWith(prev, ownedBy(me))).code).toBe(0);
  });

  it("TASK-006 AC-4 (adversary F1): a --prev-config symbolic link is refused before the start, naming the file and the fix", async () => {
    const prev = file("prev.yaml", config);
    chmodSync(prev, 0o600);
    const link = join(dir, "link.yaml");
    symlinkSync(prev, link);
    const result = await serveWith(link);
    expect([result.code, result.err, result.calls]).toEqual([1, [`serve: invalid configuration:\n${link} is a symbolic link; give the path of the file itself`], []]);
  });

  it("TASK-006 AC-4 (adversary F1): a --prev-config file in a folder group may write is refused before the start, naming the file and the fix", async () => {
    const prev = file("prev.yaml", config);
    chmodSync(prev, 0o600);
    chmodSync(dir, 0o775);
    try {
      const result = await serveWith(prev);
      expect([result.code, result.err, result.calls]).toEqual([
        1,
        [`serve: invalid configuration:\n${prev}: its folder ${realpathSync(dir)} is writable by group or other; move the file to a folder only its owner may write`],
        [],
      ]);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it("TASK-006 AC-4 (adversary-2 G1): a --prev-config folder swapped for a symlink, or reached through a folder symlink, under a folder others may write is refused before the start", async () => {
    const real = realpathSync(dir);
    const exposed = join(real, "exposed");
    mkdirSync(exposed);
    chmodSync(exposed, 0o777);
    const notes = join(exposed, "notes");
    mkdirSync(notes, { mode: 0o755 });
    chmodSync(notes, 0o755);
    writeFileSync(join(notes, "evil.md"), config, { mode: 0o644 });
    // A folder symlink in a private folder whose target lies under the exposed folder.
    const cfg = join(real, "cfg");
    mkdirSync(cfg, { mode: 0o700 });
    symlinkSync(notes, join(cfg, "alias"));
    // A folder in the exposed folder, renamed away and replaced by a symlink to the notes.
    const swapped = join(exposed, "prev");
    symlinkSync(notes, swapped);
    for (const prev of [join(cfg, "alias", "evil.md"), join(swapped, "evil.md")]) {
      const result = await serveWith(prev);
      expect([result.code, result.err, result.calls]).toEqual([
        1,
        [`serve: invalid configuration:\n${prev}: folder ${exposed} on its path is writable by group or other without the sticky bit; remove that access (chmod go-w) or move the file`],
        [],
      ]);
    }
  });

  it("TASK-006 AC-4: diff reads a symlink in a group-writable folder without the checks", async () => {
    const old = file("old.yaml", configText(narrow));
    const now = file("new.yaml", configText(wide));
    symlinkSync(old, join(dir, "old-link.yaml"));
    chmodSync(dir, 0o777);
    try {
      expect((await capture(["diff", "--config", join(dir, "old-link.yaml"), now])).code).toBe(WIDENED);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it("TASK-006 AC-4: diff reads a group-writable file without the check", async () => {
    const old = file("old.yaml", configText(narrow));
    const now = file("new.yaml", configText(wide));
    chmodSync(old, 0o666);
    chmodSync(now, 0o666);
    expect((await capture(["diff", "--config", old, now])).code).toBe(WIDENED);
  });
});

describe("TASK-016 AC-3 (PRD-001.R9): the mv check comes before any audit file", () => {
  it("TASK-016 AC-3: serve and dry-run refuse with the same line, and serve opens no audit log or tools", async () => {
    const vault = join(realpathSync(dir), "vault");
    mkdirSync(vault);
    const text = configText(narrow, "writes: true\n").replace("root: /srv/vault", `root: ${vault}`);
    const prev = ["--prev-config", file("prev.yaml", text)];
    const started = await serve(text, prev, { mvFails: true });
    expect([started.code, started.err.at(-1), started.calls]).toEqual([1, `serve: ${MV_REFUSAL}`, []]);
    const { wiring } = fake(text, { mvFails: true });
    const dry = await capture(["dry-run", "--config", "c.yaml", ...prev], { wiring, untilStopped: () => Promise.resolve() });
    expect([dry.code, dry.out, dry.err.at(-1)]).toEqual([1, ["a.md", "start would accept the access rules"], `dry-run: ${MV_REFUSAL}`]);
  });
});

describe("TASK-016 AC-4 (PRD-001.R9, R47): --prev-config is a file of its own", () => {
  /** A start whose configuration is a real file, `prev` its --prev-config; the exit and last error line. */
  async function start(audit: { file?: string; keyFile?: string }, prev: (config: string) => string) {
    const vault = join(realpathSync(dir), "vault");
    mkdirSync(vault, { recursive: true });
    const text = configText(narrow)
      .replace("root: /srv/vault", `root: ${vault}`)
      .replace("/var/lib/gummy/audit.jsonl", audit.file ?? join(dir, "audit.jsonl"))
      .replace("/etc/gummy/audit.key", audit.keyFile ?? join(dir, "audit.key"));
    const config = file("config.yaml", text);
    const { wiring, calls } = fake(text);
    const result = await capture(["serve", "--config", config, "--prev-config", prev(config)], { wiring, untilStopped: () => Promise.resolve() });
    return { code: result.code, last: result.err.at(-1), calls };
  }

  it("TASK-016 AC-4: --prev-config naming the configuration file, audit.file or audit.keyFile is refused before any audit file", async () => {
    const prev = realpathSync(file("prev.yaml", configText(narrow)));
    expect(await start({}, (config) => config)).toEqual({ code: 1, last: "serve: --prev-config: must differ from the configuration file", calls: [] });
    expect(await start({ file: prev }, () => prev)).toEqual({ code: 1, last: "serve: --prev-config: must differ from audit.file", calls: [] });
    expect(await start({ keyFile: prev }, () => prev)).toEqual({ code: 1, last: "serve: --prev-config: must differ from audit.keyFile", calls: [] });
    // The same file under another name: a hard link is refused too, by the one-link check on the read (TASK-039).
    const hard = join(realpathSync(dir), "hard.yaml");
    linkSync(prev, hard);
    expect(await start({ file: hard }, () => prev)).toEqual({ code: 1, last: `serve: invalid configuration:\n${prev} has more than one link; remove the other names for the file (find -xdev -samefile on its file system lists them)`, calls: [] });
    const distinct = file("distinct.yaml", configText(narrow));
    expect((await start({}, () => distinct)).last ?? "").not.toContain("must differ");
  });
});

describe("TASK-023 AC-3: the --prev-config baseline compares identities, not spellings", () => {
  /** A real configuration file and the files it names. */
  function setup() {
    const base = realpathSync(dir);
    mkdirSync(join(base, "vault"));
    const text = configText(narrow)
      .replace("root: /srv/vault", `root: ${join(base, "vault")}`)
      .replace("/var/lib/gummy/audit.jsonl", join(base, "audit.jsonl"))
      .replace("/etc/gummy/audit.key", join(base, "audit.key"));
    return { base, text, config: file("config.yaml", text) };
  }

  async function last(config: string, prev: string, wiring: Wiring) {
    const result = await capture(["serve", "--config", config, "--prev-config", prev], { wiring, untilStopped: () => Promise.resolve() });
    return result.err.at(-1);
  }

  // A hard link is refused earlier, by the one-link check on the read (TASK-039); another spelling through a linked folder reaches the identity check.
  it("TASK-023 AC-3: the configuration file through another spelling is refused as --prev-config", async () => {
    const { base, text, config } = setup();
    symlinkSync(base, join(base, "alias"));
    expect(await last(config, join(base, "alias", "config.yaml"), fake(text).wiring)).toBe("serve: --prev-config: must differ from the configuration file");
  });

  it("TASK-023 AC-3: audit.keyFile through another spelling is refused as --prev-config", async () => {
    const { base, text } = setup();
    symlinkSync(base, join(base, "alias"));
    const prev = file("prev.yaml", text);
    const keyed = text.replace(join(base, "audit.key"), join(base, "alias", "prev.yaml"));
    const config = file("config.yaml", keyed);
    expect(await last(config, prev, fake(keyed).wiring)).toBe("serve: --prev-config: must differ from audit.keyFile");
  });

  it("TASK-039: a hard link of the configuration file is refused as --prev-config by its link count", async () => {
    const { base, text, config } = setup();
    linkSync(config, join(base, "prev.yaml"));
    expect(await last(config, join(base, "prev.yaml"), fake(text).wiring)).toMatch(/has more than one link; remove the other names for the file \(find -xdev -samefile on its file system lists them\)$/u);
  });

  it("TASK-023 AC-3: the configuration's identity is the one of the descriptor it was read from", async () => {
    const { base, text, config } = setup();
    symlinkSync(base, join(base, "alias"));
    const prev = join(base, "alias", "config.yaml");
    const { wiring } = fake(text);
    // The path is given another file right after the read; the file that was read is still `prev`.
    const swapping: Wiring = {
      ...wiring,
      loadConfig: async (path) => {
        const loaded = await loadConfig(path);
        renameSync(file("next.yaml", text), path);
        return loaded;
      },
    };
    expect(await last(config, prev, swapping)).toBe("serve: --prev-config: must differ from the configuration file");
  });
});
