import { chmod, lstat, mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { type FolderStat, folderStat, lookupSteps, walkTrusted } from "./trusted-path.js";

describe("TASK-016 AC-5 (PRD-001.R9): the trusted path walk", () => {
  let base: string;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "trusted-path-")));
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const folder = async (parent: string, name: string, mode: number): Promise<string> => {
    const made = join(parent, name);
    await mkdir(made);
    await chmod(made, mode);
    return made;
  };
  const walk = (path: string, statOf: FolderStat = folderStat) =>
    walkTrusted(path, "thing", "the thing", statOf, (error) => new Error("lookup failed", { cause: error }));
  const ownedBy =
    (uid: number, only: string): FolderStat =>
    async (path) =>
      Object.assign(await lstat(path), path === only ? { uid } : {});

  it("TASK-016 AC-5: a folder walks to itself, the steps ending with the real folder", async () => {
    const a = await folder(base, "a", 0o700);
    expect(await walk(a)).toEqual({ real: a, location: a });
    expect((await lookupSteps(a, folderStat)).at(-1)?.path).toBe(a);
  });

  it("TASK-016 AC-5: a link is followed and the real folder is returned", async () => {
    const real = await folder(base, "real", 0o700);
    await symlink(real, join(base, "link"));
    expect(await walk(join(base, "link"))).toEqual({ real, location: real });
  });

  it("TASK-016 AC-5: a link owned by another user is refused, one owned by root is followed", async () => {
    const real = await folder(base, "real", 0o700);
    const link = join(base, "link");
    await symlink(real, link);
    const me = process.getuid?.() ?? 0;
    await expect(walk(link, ownedBy(me === 0 ? 1 : me + 1, link))).rejects.toThrow(`thing: symbolic link ${link} on its path is not owned by the server's user or root`);
    expect(await walk(link, ownedBy(0, link))).toEqual({ real, location: real });
  });

  it("TASK-016 AC-5: .. after a link steps back along the real path, as the kernel does", async () => {
    const outer = await folder(base, "outer", 0o700);
    const inner = await folder(outer, "inner", 0o700);
    const other = await folder(base, "other", 0o700);
    await symlink(inner, join(other, "link"));
    expect(await walk(`${other}/link/..`)).toEqual({ real: outer, location: outer });
  });

  it("TASK-016 AC-5: a missing folder is judged by the folders that exist, then returned with its location", async () => {
    const a = await folder(base, "a", 0o700);
    const result = await walk(join(a, "x", "y"));
    expect(result).toMatchObject({ location: join(a, "x", "y"), next: join(a, "x") });
    expect("missing" in result).toBe(true);
    const open = await folder(base, "open", 0o777);
    await expect(walk(join(open, "x"))).rejects.toThrow(`thing: folder ${open} on its path is writable by group or other without the sticky bit`);
  });

  it("TASK-016 AC-5: a sticky folder above the real one may be writable by others; the real folder may not", async () => {
    const sticky = await folder(base, "sticky", 0o1777);
    const below = await folder(sticky, "below", 0o700);
    expect(await walk(below)).toEqual({ real: below, location: below });
    await expect(walk(sticky)).rejects.toThrow(`thing: its folder ${sticky} is writable by group or other`);
  });

  it("TASK-016 AC-5: a path that is not absolute is refused with one line, before any lookup", async () => {
    const looked: string[] = [];
    const statOf: FolderStat = (path) => {
      looked.push(path);
      return folderStat(path);
    };
    await expect(walk("relative/folder", statOf)).rejects.toThrow("thing: relative/folder is not an absolute path");
    await expect(lookupSteps("relative", statOf)).rejects.toThrow("relative is not an absolute path");
    expect(looked).toEqual([]);
  });

  it("TASK-016 AC-5: .. after a missing folder is refused, since the kernel cannot resolve it", async () => {
    const a = await folder(base, "a", 0o700);
    // Joined by hand: path.join would fold the ..
    await expect(walk(`${a}/missing/../other`)).rejects.toThrow(`thing: ${a}/missing/../other has .. after a missing folder`);
    await expect(walk(`${a}/missing/x/../..`)).rejects.toThrow("has .. after a missing folder");
    // .. before the missing folder is resolved as usual.
    expect(await walk(`${a}/../a/missing`)).toMatchObject({ location: join(a, "missing") });
  });
});
