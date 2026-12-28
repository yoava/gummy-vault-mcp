import type { Stats } from "node:fs";

import { mapsUid, readUidMap } from "./user-namespace.js";

/** Mode bits that let group or other change a file the server trusts. */
export const GROUP_OTHER_WRITE = 0o022;

/** The refusal of a trusted file with another hard link, another name for it that the placement check never saw. */
export function oneLinkProblem(what: string): string {
  return `${what} has more than one link; remove the other names for the file (find -xdev -samefile on its file system lists them)`;
}

/** Who may own what `requireOwner` checks: the server's user, or also root (a folder such as `/etc/x`). */
export type Owners = "user" | "user or root";

/**
 * Refuses a file or folder not owned by one of `owners`, or with any of
 * `bits` set in its mode; `problem` names what those bits allow and the fix.
 * In a user namespace without root (`uidMap`), root's folder is refused too:
 * it looks the same as a stranger's.
 */
export function requireOwner(stat: Stats, what: string, bits: number, problem: string, owners: Owners = "user", uidMap: () => string | undefined = readUidMap): void {
  if (stat.uid !== process.getuid?.() && !(owners === "user or root" && stat.uid === 0)) {
    const map = owners === "user or root" ? uidMap() : undefined;
    if (!mapsUid(map, 0) && !mapsUid(map, stat.uid)) {
      throw new Error(
        `${what} has an owner this process cannot see, because its user namespace maps neither root nor that owner; if this is a systemd user unit, remove PrivateTmp, ProtectSystem, ProtectHome, ReadOnlyPaths and other options that set one up; never chown a system folder such as /home`,
      );
    }
    // The map can be unreadable, and a container's can hide the host's root, so this advice too spares system folders.
    const spare = owners === "user or root" ? ", but never a system folder such as /home" : "";
    throw new Error(`${what} is not owned by the server's ${owners}; chown it to that user${spare}`);
  }
  if ((stat.mode & bits) !== 0) {
    throw new Error(`${what} is ${problem}`);
  }
}
