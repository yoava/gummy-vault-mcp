import type * as Fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Config } from "./contracts.js";
import { run, USAGE } from "./cli.js";
import type { Wiring } from "./wiring.js";

/** `fs.constants.O_NOFOLLOW` as the platform reports it, or absent, as on Windows, while `present` is false. */
const noFollow = vi.hoisted(() => ({ present: true }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>();
  const constants = { ...actual.constants };
  Object.defineProperty(constants, "O_NOFOLLOW", {
    enumerable: true,
    get: () => (noFollow.present ? actual.constants.O_NOFOLLOW : undefined),
  });
  return { ...actual, constants };
});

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
  it("TASK-006 AC-1: without O_NOFOLLOW every module imports, --version, diff and migrate-config run as usual, and serve stops at its first open naming the flag", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gvm-cli-flags-"));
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
    const rules = join(dir, "rules.yaml");
    writeFileSync(
      rules,
      `${head}principals:\n  owner: { issuer: https://example.cloudflareaccess.com, email: owner@example.com }\nrules:\n  - { id: owner-all, files: { path: ["**"] }, allow: { owner: [list] } }\n`,
    );
    const grants = join(dir, "grants.yaml");
    writeFileSync(
      grants,
      `${head}grants:\n  - issuer: https://example.cloudflareaccess.com\n    email: owner@example.com\n    tools: ["*"]\n    paths: ["**"]\n`,
    );
    /** Each command through freshly imported modules, so their import runs with the flags as they are now. */
    const commands = async (): Promise<Record<string, { code: number; out: string[]; err: string[] }>> => {
      vi.resetModules();
      const cli = await import("./cli.js");
      const { wiring } = await import("./wiring.js");
      const results: Record<string, { code: number; out: string[]; err: string[] }> = {};
      for (const args of [["--version"], ["diff", "--config", rules], ["migrate-config", "--config", grants], ["serve", "--config", rules]]) {
        const out: string[] = [];
        const err: string[] = [];
        const code = await cli.run(args, { out: (l) => out.push(l), err: (l) => err.push(l) }, { wiring, untilStopped: () => Promise.resolve() });
        results[args[0] ?? ""] = { code, out, err };
      }
      return results;
    };
    try {
      const usual = await commands();
      noFollow.present = false;
      const absent = await commands();
      for (const name of ["--version", "diff", "migrate-config"]) expect(absent[name], name).toEqual(usual[name]);
      expect(absent["diff"]?.code).toBe(3);
      expect(absent["migrate-config"]?.code).toBe(0);
      expect(absent["serve"]).toEqual({ code: 1, out: [], err: [OFF_WARNING, "serve: open flag O_NOFOLLOW is missing on this platform"] });
    } finally {
      noFollow.present = true;
      vi.resetModules();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
