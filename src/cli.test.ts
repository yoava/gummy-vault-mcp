import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { run, USAGE } from "./cli.js";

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
    for (const args of [["--nope"], ["serve"], ["serve", "--config"], ["dry-run", "-c", "x"]]) {
      const result = await capture(args);
      expect(result.code).toBe(2);
      expect(result.out).toEqual([]);
      expect(result.err).toEqual([USAGE]);
    }
  });
});
