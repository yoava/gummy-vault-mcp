import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { appendFlags, createFlags, dirFlags, fileFlags, privateReadFlags, type FlagName, type FlagTable } from "./flags.js";

/** Distinct bits, so the OR shows which flags a set took. */
const TABLE: Record<FlagName, number> = {
  O_RDONLY: 0,
  O_WRONLY: 1 << 0,
  O_RDWR: 1 << 1,
  O_APPEND: 1 << 2,
  O_CREAT: 1 << 3,
  O_EXCL: 1 << 4,
  O_NOFOLLOW: 1 << 5,
  O_DIRECTORY: 1 << 6,
  O_NONBLOCK: 1 << 7,
  O_NOCTTY: 1 << 8,
};

const SETS: [string, (table: FlagTable) => number, FlagName[]][] = [
  ["dirFlags", dirFlags, ["O_RDONLY", "O_NOFOLLOW", "O_DIRECTORY"]],
  ["fileFlags", fileFlags, ["O_RDONLY", "O_NOFOLLOW", "O_NONBLOCK", "O_NOCTTY"]],
  ["privateReadFlags", privateReadFlags, ["O_RDONLY", "O_NOFOLLOW", "O_NONBLOCK"]],
  ["createFlags", createFlags, ["O_WRONLY", "O_CREAT", "O_EXCL", "O_NOFOLLOW"]],
  ["appendFlags", appendFlags, ["O_RDWR", "O_APPEND", "O_CREAT", "O_NOFOLLOW", "O_NONBLOCK"]],
];

describe("TASK-006 AC-1 (PRD-001.R9): open flags checked at use", () => {
  it.each(SETS)("TASK-006 AC-1: %s is the OR of its flags", (_, set, names) => {
    expect(set(TABLE)).toBe(names.reduce((flags, name) => flags | TABLE[name], 0));
  });

  it.each(SETS)("TASK-006 AC-1: %s throws naming any of its flags that is not a number", (_, set, names) => {
    for (const name of names) {
      for (const missing of [undefined, "1"]) {
        expect(() => set({ ...TABLE, [name]: missing }), `${name} ${String(missing)}`).toThrow(
          `open flag ${name} is missing on this platform`,
        );
      }
    }
  });

  it("TASK-006 AC-1: no module but flags.ts takes open flags from node:fs or opens by a flag string", () => {
    const src = fileURLToPath(new URL("..", import.meta.url));
    const modules = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(
      (rel) => rel.endsWith(".ts") && !rel.endsWith(".test.ts") && rel !== join("fs", "flags.ts"),
    );
    expect(modules.length).toBeGreaterThan(10);
    const offenders = modules.filter((rel) => {
      const text = readFileSync(join(src, rel), "utf8");
      return (
        /import\s*\{[^}]*\bconstants\b[^}]*\}\s*from\s*"node:fs(?:\/promises)?"/u.test(text) ||
        /\bfs\.constants\b/u.test(text) ||
        /\bopen\([^;]*,\s*["'][wa]x\+?["']/u.test(text)
      );
    });
    expect(offenders).toEqual([]);
  });
});
