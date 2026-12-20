import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { groupNameProblem, lookupGroup, MAX_GID } from "./socket-group.js";

describe("TASK-021 AC-1 (PRD-001.R22, W93): a socket group name", () => {
  it.each(["mcp", "cloudflared", "_svc", "Domain.Users", "web-data", "machine$", "a".repeat(32)])("TASK-021 AC-1: %s may be looked up", (name) => {
    expect(groupNameProblem(name)).toBeUndefined();
  });

  it.each(["989", "0"])("TASK-021 AC-1: the string %s is refused, as getent would read it as a gid", (name) => {
    expect(groupNameProblem(name)).toBe("write a gid as a number, without quotes");
  });

  it.each(["-s", "--service=files", "a:b", "a b", "a\nb", "a/b", ".hidden", "9lives", "a;id", "$(id)", "a$b", "gr\u00fcn", "a".repeat(33), ""])(
    "TASK-021 AC-1: %j is refused, so it is never an argument of getent",
    (name) => {
      expect(groupNameProblem(name)).toContain("must be a group name");
    },
  );
});

describe("TASK-021 AC-1 (PRD-001.R22, W93): a group name resolves through getent", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gvm-getent-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** A stand-in for getent: records its arguments and PATH, then runs `body`. */
  const getent = (body: string, name = "getent"): string => {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$#" "$@" "$PATH" > '${join(dir, "seen")}'\n${body}\n`, { mode: 0o700 });
    return path;
  };

  it("TASK-021 AC-1: the gid is the third field of the group's entry, asked with no shell and a fixed PATH", async () => {
    const fake = getent("echo 'mcp:x:989:alice,bob'");
    expect(await lookupGroup("mcp", [fake])).toBe(989);
    expect(readFileSync(join(dir, "seen"), "utf8").split("\n").slice(0, 4)).toEqual(["2", "group", "mcp", "/usr/bin:/bin"]);
  });

  it("TASK-021 AC-1: exit 2, getent's answer for no such group, resolves to nothing", async () => {
    expect(await lookupGroup("mcp", [getent("exit 2")])).toBeUndefined();
  });

  it.each([
    ["another failure", "exit 1"],
    ["a crash", "kill -9 $$"],
    ["no entry", "exit 0"],
    ["another group's entry", "echo 'other:x:989:'"],
    ["a gid that is not a number", "echo 'mcp:x:abc:'"],
    ["a negative gid", "echo 'mcp:x:-1:'"],
    ["a gid with a leading zero", "echo 'mcp:x:0989:'"],
    ["a gid past the kernel's range", `echo 'mcp:x:${String(MAX_GID + 1)}:'`],
    ["too few fields", "echo 'mcp:x:989'"],
    ["too many fields", "echo 'mcp:x:989:a:b'"],
    ["two gids", "echo 'mcp:x:989:'; echo 'mcp:x:990:'"],
    ["an entry after another group's", "echo 'other:x:1:'; echo 'mcp:x:989:'"],
  ])("TASK-021 AC-1: %s is refused, never guessed", async (_what, body) => {
    await expect(lookupGroup("mcp", [getent(body)])).rejects.toThrow("http.socketGroup: cannot look up group mcp");
  });

  it("TASK-021 AC-1: the same entry twice is one gid, and the largest gid is accepted", async () => {
    expect(await lookupGroup("mcp", [getent("echo 'mcp:x:989:'; echo 'mcp:x:989:a'")])).toBe(989);
    expect(await lookupGroup("mcp", [getent(`echo 'mcp:*:${String(MAX_GID)}:'`)])).toBe(MAX_GID);
    expect(await lookupGroup("mcp", [getent("echo 'mcp:x:0:'")])).toBe(0);
  });

  it("TASK-021 AC-1: the first getent that exists answers; with none the refusal names the gid as the way out", async () => {
    expect(await lookupGroup("mcp", [join(dir, "absent"), getent("echo 'mcp:x:989:'")])).toBe(989);
    await expect(lookupGroup("mcp", [join(dir, "absent"), join(dir, "absent2")])).rejects.toThrow("no getent at");
    await expect(lookupGroup("mcp", [join(dir, "absent")])).rejects.toThrow("write its gid as a number");
  });

  it("TASK-021 AC-1: a name that may not be looked up never reaches getent", async () => {
    const fake = getent("echo 'x:x:1:'");
    for (const name of ["-s", "989", "a;id", "$(id)"]) await expect(lookupGroup(name, [fake])).rejects.toThrow("http.socketGroup:");
    expect(existsSync(join(dir, "seen"))).toBe(false);
  });

  const realGetent = ["/usr/bin/getent", "/bin/getent"].some((path) => existsSync(path));
  it.skipIf(process.platform !== "linux" || !realGetent)("TASK-021 AC-1: the system's getent resolves the server's own group and no invented one", async () => {
    const name = execFileSync("/usr/bin/id", ["-gn"], { encoding: "utf8" }).trim();
    if (groupNameProblem(name) === undefined) expect(await lookupGroup(name)).toBe(process.getegid?.());
    expect(await lookupGroup("no-such-group-task-021")).toBeUndefined();
  });
});
