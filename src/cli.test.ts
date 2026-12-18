import type * as Fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "./contracts.js";
import { run, USAGE } from "./cli.js";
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

const OFF_WARNING = "warning: no stateDir, so widening checks are off; set stateDir or pass --prev-config";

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
    const dir = mkdtempSync(join(tmpdir(), "gvm-cli-"));
    const socket = join(dir, "mcp.sock");
    const closed: string[] = [];
    const config = {
      bounds: { requestBytes: 1024, timeMs: 1000 },
      http: { socket, socketMode: 0o600, allowNonLoopback: false, origins: [], paths: ["/mcp"] },
      cloudflare: { teamDomain: "https://example.cloudflareaccess.com", audience: "aud" },
      grants: [],
      warnings: [],
    } as unknown as Config;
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
      dryRun: () => Promise.reject(new Error("unused")),
      inspect: () => Promise.reject(new Error("unused")),
    };
    const err: string[] = [];
    try {
      const code = await run(["serve", "--config", "c.yaml"], { out: () => undefined, err: (l) => err.push(l) }, {
        wiring,
        untilStopped: () => Promise.resolve(),
      });
      expect(code).toBe(1);
      expect(err).toEqual([OFF_WARNING, "serve: disk full"]);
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
    writeFileSync(rules, `${head}${access}`);
    stated = join(dir, "stated.yaml");
    writeFileSync(stated, `${head}stateDir: ${join(dir, "state")}\n${access}`);
    grants = join(dir, "grants.yaml");
    writeFileSync(
      grants,
      `${head}grants:\n  - issuer: https://example.cloudflareaccess.com\n    email: owner@example.com\n    tools: ["*"]\n    paths: ["**"]\n`,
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
        cli.run(args, { out: (l) => out.push(l), err: (l) => err.push(l) }, { wiring, untilStopped: () => Promise.resolve() }),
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
    // The configuration's own read is the only open: the audit key and log, the vault and the state are never opened.
    expect(absent["serve"]).toEqual({
      code: 1,
      out: [],
      err: [OFF_WARNING, "serve: open flag O_NOFOLLOW is missing on this platform"],
      opens: [`open ${rules}`],
    });
  });

  it("TASK-006 AC-1: without O_NOFOLLOW a start with stateDir names the flag, not an unreadable accepted state", async () => {
    mkdirSync(join(dir, "state"), { mode: 0o700 });
    writeFileSync(join(dir, "state", "accepted-rules.json"), "{}\n", { mode: 0o600 });
    const { serve } = await commands(["O_NOFOLLOW"], [["serve", "--config", stated]]);
    expect(serve).toEqual({ code: 1, out: [], err: ["serve: open flag O_NOFOLLOW is missing on this platform"], opens: [`open ${stated}`] });
  });

  it.skipIf(process.platform !== "linux")(
    "TASK-006 AC-1: without O_NOCTTY, which only file reads need, dry-run stops naming the flag before reading the vault",
    async () => {
      writeFileSync(join(dir, "vault", "a.md"), "a");
      const { "dry-run": dryRun } = await commands(["O_NOCTTY"], [["dry-run", "--config", rules]]);
      expect(dryRun?.code).toBe(1);
      expect(dryRun?.err.at(-1)).toBe("dry-run: open flag O_NOCTTY is missing on this platform");
      expect(dryRun?.opens).toEqual([`open ${rules}`]);
    },
  );
});
