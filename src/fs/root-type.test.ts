import { describe, expect, it } from "vitest";
import type { Host } from "./host.js";
import { rootTypeCheck } from "./root-type.js";

const EXT4 = 0xef53;
const BTRFS = 0x9123683e;
const XFS = 0x58465342;
const V9FS = 0x01021997;
const TMPFS = 0x01021994;
const NTFS3 = 0x7366746e;

/** The check on `host` with every type at `/vault`, recording each statfs call. */
function check(wsl: Host["wsl"], type: number) {
  const calls: string[] = [];
  const rootType = rootTypeCheck(
    () => ({ platform: "linux", wsl }),
    (path) => {
      calls.push(path);
      return Promise.resolve({ type });
    },
  );
  return { rootType, calls };
}

describe("TASK-005 AC-3 (PRD-001.R9): the WSL root allowlist", () => {
  it.each([
    ["ext4", EXT4],
    ["btrfs", BTRFS],
    ["xfs", XFS],
  ])("TASK-005 AC-3: under WSL 2 a root on %s is allowed", async (_name, type) => {
    const { rootType, calls } = check("wsl2", type);
    expect(await rootType("/vault")).toBeUndefined();
    expect(calls).toEqual(["/vault"]);
  });

  it.each([
    ["9p", V9FS, "0x1021997"],
    ["tmpfs", TMPFS, "0x1021994"],
    ["ntfs3", NTFS3, "0x7366746e"],
  ])("TASK-005 AC-3: under WSL 2 or an unknown WSL a root on %s is refused, naming the type", async (_name, type, hex) => {
    for (const wsl of ["wsl2", "unknown"] as const) {
      expect(await check(wsl, type).rootType("/vault")).toBe(
        `filesystem type ${hex} is not supported under WSL; keep the vault in the distro's own ext4, btrfs or xfs filesystem (README "Platforms")`,
      );
    }
  });

  it("TASK-047 AC-2: under WSL a root whose filesystem type cannot be read is never allowed", async () => {
    for (const wsl of ["wsl2", "unknown"] as const) {
      const rootType = rootTypeCheck(
        () => ({ platform: "linux", wsl }),
        () => Promise.reject(new Error("EIO: i/o error, statfs")),
      );
      await expect(rootType("/vault")).rejects.toThrow("EIO");
    }
  });

  it("TASK-005 AC-3: native Linux is unchanged: no statfs, any type", async () => {
    const { rootType, calls } = check("none", V9FS);
    expect(await rootType("/vault")).toBeUndefined();
    expect(calls).toEqual([]);
  });
});
