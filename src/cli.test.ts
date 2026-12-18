import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Config } from "./contracts.js";
import { run, USAGE } from "./cli.js";
import type { Wiring } from "./wiring.js";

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
