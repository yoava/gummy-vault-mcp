import { execFile } from "node:child_process";
import { promisify } from "node:util";

/** Looks a group name up in the system's group database; undefined when it has no such group. */
export type GroupLookup = (name: string) => Promise<number | undefined>;

/** The largest gid the kernel assigns; 2^32 - 1 means "no change". */
export const MAX_GID = 0xffff_fffe;

const GETENT = ["/usr/bin/getent", "/bin/getent"];
const LOOKUP_TIMEOUT_MS = 10_000;
const run = promisify(execFile);

/**
 * Why `name` may not be looked up as a group, or undefined. Only portable
 * names pass: `getent` reads a leading `-` as an option and a number as a
 * gid, and a `:` or line break would forge a field of its answer.
 */
export function groupNameProblem(name: string): string | undefined {
  if (/^[0-9]+$/u.test(name)) return "write a gid as a number, without quotes";
  if (name.length > 32 || !/^[A-Za-z_][A-Za-z0-9_.-]*\$?$/u.test(name)) {
    return "must be a group name of letters, digits, '_', '.' and '-' (at most 32, starting with a letter or '_', with an optional trailing '$'), or a gid";
  }
  return undefined;
}

/**
 * The gid of the group `name` from `getent group`, so every source of the
 * system's group database counts (files, LDAP, systemd), not `/etc/group`
 * alone. Runs without a shell, with a fixed PATH, at the first of
 * `candidates` that exists. Throws when no answer can be had or trusted.
 */
export async function lookupGroup(name: string, candidates: readonly string[] = GETENT): Promise<number | undefined> {
  const problem = groupNameProblem(name);
  if (problem !== undefined) throw new Error(`http.socketGroup: ${problem}`);
  for (const getent of candidates) {
    let stdout: string;
    try {
      ({ stdout } = await run(getent, ["group", name], {
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
        encoding: "utf8",
        timeout: LOOKUP_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      }));
    } catch (error) {
      if (codeOf(error) === "ENOENT") continue;
      // getent exits 2 when the database has no such key.
      if (codeOf(error) === 2) return undefined;
      throw new Error(`http.socketGroup: cannot look up group ${name}: ${getent} failed`, { cause: error });
    }
    return gidIn(stdout, name);
  }
  throw new Error(`http.socketGroup: cannot look up group ${name}: no getent at ${candidates.join(" or ")}; write its gid as a number`);
}

/** The gid of a `name:password:gid:members` answer; every line must be that group with one gid. */
function gidIn(stdout: string, name: string): number {
  const gids = new Set<number>();
  for (const line of stdout.split("\n")) {
    if (line === "") continue;
    const fields = line.split(":");
    const gid = fields[2] ?? "";
    if (fields.length !== 4 || fields[0] !== name || !/^(?:0|[1-9][0-9]{0,9})$/u.test(gid) || Number(gid) > MAX_GID) {
      throw new Error(`http.socketGroup: cannot look up group ${name}: getent gave an answer that is not that group's entry`);
    }
    gids.add(Number(gid));
  }
  const [gid] = gids;
  if (gid === undefined || gids.size !== 1) {
    throw new Error(`http.socketGroup: cannot look up group ${name}: getent gave ${gids.size === 0 ? "no entry" : "several gids"}`);
  }
  return gid;
}

function codeOf(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}
