import { describe, expect, it } from "vitest";
import { run, USAGE } from "./cli.js";
import { FakeFacts, fixtureConfig, fixtureFiles, ISSUER } from "./policy/testing.js";
import { TypeVault } from "./policy/vault.js";
import { FakeResolver } from "./resolver/testing.js";
import type { Wiring } from "./wiring.js";

/** Wiring over the ADR-003 fixture that records every component built; only `inspect` may be used. */
function fake(): { readonly wiring: Wiring; readonly calls: string[] } {
  const calls: string[] = [];
  const config = fixtureConfig("/srv/vault");
  const refuse = (name: string) => () => {
    calls.push(name);
    return Promise.reject(new Error(`${name} must not run`));
  };
  const wiring: Wiring = {
    loadConfig: () => Promise.resolve(config),
    audit: refuse("audit"),
    tools: refuse("tools"),
    authenticate: () => () => Promise.resolve({ ok: false, reason: "missing-assertion" }),
    checkWrites: refuse("checkWrites"),
    dryRun: refuse("dryRun"),
    inspect: () => {
      calls.push("inspect");
      return Promise.resolve({
        vault: new TypeVault(config, new FakeResolver(fixtureFiles())),
        facts: new FakeFacts(),
        close: () => {
          calls.push("close");
          return Promise.resolve();
        },
      });
    },
  };
  return { wiring, calls };
}

async function capture(args: string[]) {
  const { wiring, calls } = fake();
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(args, { out: (l) => out.push(l), err: (l) => err.push(l) }, {
    wiring,
    untilStopped: () => Promise.resolve(),
    host: { platform: "linux", wsl: "none" },
  });
  return { code, out, err, calls };
}

describe("PRD-001.R64 TASK-003 AC-10: explain and audit commands", () => {
  it("AC-10: explain prints the decision for a principal id, read-only", async () => {
    const result = await capture(["explain", "--config", "c.yaml", "--as", "owner-login", "--action", "edit", "--path", "notes/b.md"]);
    expect(result.code).toBe(0);
    expect(result.err).toEqual([]);
    expect(result.out).toEqual(
      expect.arrayContaining(["decision: refused (limit)", "rules: sensitive-ro", "fact property sensitive: true"]),
    );
    expect(result.calls).toEqual(["inspect", "close"]);
  });

  it("AC-10: explain takes an issuer and a subject, flags in any order, and --to for a move", async () => {
    const result = await capture([
      "explain",
      "--path",
      "notes/a.md",
      "--to",
      "notes/c.md",
      "--action",
      "move",
      "--as",
      ISSUER,
      "assistant-1",
      "--config",
      "c.yaml",
    ]);
    expect(result.code).toBe(0);
    expect(result.out).toEqual(expect.arrayContaining([`caller: ${ISSUER} assistant-1`, "decision: refused (deny)", "to path: notes/c.md"]));
  });

  it("AC-10: audit prints counts without names, and names only with --list", async () => {
    const counts = await capture(["audit", "--config", "c.yaml", "--as", "owner-login"]);
    expect(counts.code).toBe(0);
    expect(counts.out).toContain("read: 6");
    expect(counts.out.join("\n")).not.toMatch(/\.md|\.png/u);
    expect(counts.calls).toEqual(["inspect", "close"]);
    const listed = await capture(["audit", "--config", "c.yaml", "--as", "owner-login", "--list"]);
    expect(listed.out).toContain("  notes/a.md");
    expect(listed.out.join("\n")).not.toMatch(/SECRET/u);
  });

  it("AC-10: an unknown principal id is an error naming --as, before the vault is opened", async () => {
    const result = await capture(["audit", "--config", "c.yaml", "--as", "nobody"]);
    expect(result.code).toBe(1);
    expect(result.err).toEqual([expect.stringMatching(/^audit: --as: "nobody" is not a principal id/u)]);
    expect(result.calls).toEqual([]);
  });

  it("AC-10: malformed explain and audit arguments are usage errors", async () => {
    for (const args of [
      ["explain", "--config", "c.yaml", "--action", "read", "--path", "a.md"],
      ["explain", "--config", "c.yaml", "--as", "owner-login", "--action", "read", "--path", "a.md", "--to", "b.md"],
      ["explain", "--config", "c.yaml", "--as", "owner-login", "--action", "view", "--path", "a.md"],
      ["explain", "--config", "c.yaml", "--as", "owner-login", "--action", "read"],
      ["explain", "--config", "c.yaml", "--as", "a", "b", "c", "--action", "read", "--path", "a.md"],
      ["explain", "--config", "c.yaml", "--as", "owner-login", "--action", "read", "--path", "a.md", "--path", "b.md"],
      ["audit", "--config", "c.yaml", "--as", "owner-login", "--list", "x"],
      ["audit", "--config", "c.yaml", "--as", "owner-login", "--action", "read"],
      ["audit", "stray", "--config", "c.yaml", "--as", "owner-login"],
      ["audit", "--as", "owner-login"],
    ]) {
      const result = await capture(args);
      expect([args, result.code, result.err]).toEqual([args, 2, [USAGE]]);
    }
  });
});
