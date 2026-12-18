import { statfs } from "node:fs/promises";
import { hostOf, type Host } from "./host.js";

/** Linux `statfs` magic numbers a root may have under WSL (ADR-004 W0, F14). */
const ALLOWED: ReadonlySet<number> = new Set([
  0xef53, // ext2, ext3, ext4
  0x9123683e, // btrfs
  0x58465342, // xfs
]);

/** The `statfs` type of the filesystem holding a path; injectable for tests. */
export type StatfsOf = (path: string) => Promise<{ readonly type: number }>;

/**
 * Why the filesystem at `path` may not hold the served root on this host,
 * or undefined. `path` is the root's own path at load, and its held
 * descriptor's `/proc/self/fd` entry when pinned.
 */
export type RootType = (path: string) => Promise<string | undefined>;

/**
 * The WSL root allowlist: under any detected WSL a root must be on ext4,
 * btrfs or xfs, so a Windows drive (`/mnt/c`, 9p) fails closed. Native Linux
 * is never checked (ADR-004 W0 leaves that to the owner).
 */
export function rootTypeCheck(host: () => Host, statfsOf: StatfsOf = statfs): RootType {
  return async (path) => {
    if (host().wsl === "none") return undefined;
    const { type } = await statfsOf(path);
    if (ALLOWED.has(type)) return undefined;
    return `filesystem type 0x${type.toString(16)} is not supported under WSL; keep the vault in the distro's own ext4, btrfs or xfs filesystem (README "Platforms")`;
  };
}

/** The check on the running host. */
export const hostRootType: RootType = rootTypeCheck(() => hostOf());
