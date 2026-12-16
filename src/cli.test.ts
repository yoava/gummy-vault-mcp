import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { run } from "./cli.js";

const manifest = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

function capture(args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = run(args, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out, err };
}

describe("walking skeleton", () => {
  it("prints the package version for --version", () => {
    expect(capture(["--version"])).toEqual({
      code: 0,
      out: [manifest.version],
      err: [],
    });
  });

  it("rejects anything else with a usage error", () => {
    const result = capture(["--nope"]);
    expect(result.code).toBe(2);
    expect(result.out).toEqual([]);
    expect(result.err).toEqual(["usage: --version"]);
  });
});
