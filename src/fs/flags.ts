import { constants } from "node:fs";

/** The open flags a set may name; each must be a number where it is used. */
export type FlagName =
  | "O_RDONLY"
  | "O_WRONLY"
  | "O_RDWR"
  | "O_APPEND"
  | "O_CREAT"
  | "O_EXCL"
  | "O_NOFOLLOW"
  | "O_DIRECTORY"
  | "O_NONBLOCK"
  | "O_NOCTTY";

/** Where the flags come from: `fs.constants`, or a table a test injects. */
export type FlagTable = Readonly<Partial<Record<FlagName, unknown>>>;

/**
 * The OR of `names`, read from `table` when called, never at import, so a
 * platform without a flag (Windows lacks O_NOFOLLOW and O_DIRECTORY) still
 * runs every command that opens nothing; the first open that needs a missing
 * flag throws naming it, as `x | undefined` would silently drop it.
 */
function combine(names: readonly FlagName[], table: FlagTable): number {
  let flags = 0;
  for (const name of names) {
    const value = table[name];
    if (typeof value !== "number") throw new Error(`open flag ${name} is missing on this platform`);
    flags |= value;
  }
  return flags;
}

/** A folder, never through a symlink. */
export const dirFlags = (table: FlagTable = constants): number => combine(["O_RDONLY", "O_NOFOLLOW", "O_DIRECTORY"], table);

/** A vault file: never through a symlink, never blocking on a FIFO, never a controlling terminal. */
export const fileFlags = (table: FlagTable = constants): number =>
  combine(["O_RDONLY", "O_NOFOLLOW", "O_NONBLOCK", "O_NOCTTY"], table);

/** A file the server's user owns (audit key, accepted state, configuration): never through a symlink, never blocking. */
export const privateReadFlags = (table: FlagTable = constants): number =>
  combine(["O_RDONLY", "O_NOFOLLOW", "O_NONBLOCK"], table);

/** A new file only: fails when anything, a symlink included, exists at the name. */
export const createFlags = (table: FlagTable = constants): number =>
  combine(["O_WRONLY", "O_CREAT", "O_EXCL", "O_NOFOLLOW"], table);

/** The audit log: appended, created when absent, never through a symlink, never blocking. */
export const appendFlags = (table: FlagTable = constants): number =>
  combine(["O_RDWR", "O_APPEND", "O_CREAT", "O_NOFOLLOW", "O_NONBLOCK"], table);
