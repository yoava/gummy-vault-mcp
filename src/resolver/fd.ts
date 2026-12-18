import { lstat, open, opendir, readFile, readlink, realpath, type FileHandle } from "node:fs/promises";
import { dirFlags } from "../fs/flags.js";
import type { RootType } from "../fs/root-type.js";
import { parseRel } from "../view/path.js";

// Control characters never name a vault path (parseRel refuses them), so such names walk as special.
// eslint-disable-next-line no-control-regex
const FORBIDDEN_IN_SEGMENT = /[\u0000-\u001f\u007f/\\�]/u;

/**
 * Names refused on every platform (ADR-004 Breaks 5), each a macOS or
 * Windows alias for something other than the plain file: a `..` prefix
 * (`..namedfork`, the macOS resource fork), `:` (an NTFS stream), a trailing
 * dot or space (Windows strips them), a reserved device name (`CONIN$` and
 * `CONOUT$` included) with or without an extension (spaces before its dot
 * included), and the 8.3 short-name spelling (a base of at most 8
 * characters holding `~` and a digit, an extension of at most 3). The 8.3
 * rule filters spellings only; exact short names need the on-disk check.
 */
export const REFUSED_SEGMENT_RULES = {
  dotDotPrefix: /^\.\./u,
  stream: /:/u,
  trailingDotOrSpace: /[. ]$/u,
  // The stem before the first dot, less the spaces Win32 strips there: `.` would miss an extension holding U+2028 or U+2029.
  reservedDevice: /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]|CONIN\$|CONOUT\$) *(?:\.|$)/iu,
  shortName: /^(?=[^.]*~)(?=[^.]*[0-9])[^.]{1,8}(?:\.[^.]{1,3})?$/u,
} as const satisfies Record<string, RegExp>;

/**
 * True for a name the resolver can serve: well-formed Unicode, NFC, no
 * control character (U+0000-U+001F, U+007F), slash, backslash or replacement
 * character, not "." or "..", and none of the REFUSED_SEGMENT_RULES.
 */
export function validSegment(segment: string): boolean {
  return (
    segment !== "" &&
    segment.isWellFormed() &&
    segment !== "." &&
    segment !== ".." &&
    !FORBIDDEN_IN_SEGMENT.test(segment) &&
    segment === segment.normalize("NFC") &&
    !Object.values(REFUSED_SEGMENT_RULES).some((rule) => rule.test(segment))
  );
}

/** Splits a root-relative path into valid segments, or undefined when it is not one. */
export function segmentsOf(rel: string): string[] | undefined {
  if (typeof rel !== "string" || rel === "") return undefined;
  const segments = rel.split("/");
  return segments.every(validSegment) ? segments : undefined;
}

/** The kernel path of an open fd, or of `name` inside the open folder: resolved relative to the fd, never from the root. */
export function procPath(handle: FileHandle, name?: string): string {
  return name === undefined ? `/proc/self/fd/${String(handle.fd)}` : `/proc/self/fd/${String(handle.fd)}/${name}`;
}

export function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

export async function closeQuietly(handle: FileHandle | undefined): Promise<void> {
  if (handle === undefined) return;
  try {
    await handle.close();
  } catch {
    // The fd is released either way; nothing was read through it.
  }
}

/**
 * Opens `root` (realpath'd) as a folder, checks the kernel agrees on its
 * path, and checks the filesystem type on the held descriptor, so the type
 * judged is the root served; closes the folder on any refusal.
 */
export async function openRoot(root: string, rootType: RootType): Promise<{ readonly real: string; readonly handle: FileHandle }> {
  const real = await realpath(root);
  const handle = await open(real, dirFlags());
  try {
    if ((await readlink(procPath(handle))) !== real) throw new Error("root moved while opening");
    const problem = await rootType(procPath(handle));
    if (problem !== undefined) throw new Error(`root: ${problem}`);
  } catch (error) {
    await closeQuietly(handle);
    throw error;
  }
  return { real, handle };
}

/**
 * Opens a child folder without following a symlink. O_DIRECTORY reports a
 * symlink as ENOTDIR, so lstat (read-only, never used for access) tells a
 * symlink, which is "special", from a file, which makes the path missing.
 */
export async function openFolder(parent: FileHandle, name: string): Promise<FileHandle> {
  try {
    return await open(procPath(parent, name), dirFlags());
  } catch (error) {
    if (errorCode(error) === "ENOTDIR" && (await lstat(procPath(parent, name))).isSymbolicLink()) {
      throw Object.assign(new Error("symlink in path"), { code: "ELOOP" });
    }
    throw error;
  }
}

/** Reads at most `maxBytes` from the fd; undefined when the file holds more (it grew after fstat). */
export async function readBounded(
  handle: FileHandle,
  size: number,
  maxBytes: number,
): Promise<Uint8Array | undefined> {
  const buffer = new Uint8Array(Math.min(size, maxBytes) + 1);
  let length = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
    if (length > maxBytes) return undefined;
    if (length === buffer.length) return undefined;
  }
  return buffer.subarray(0, length);
}

/** The mount id of an open fd, from /proc/self/fdinfo; throws when the kernel does not report one. */
export async function mountId(handle: FileHandle): Promise<string> {
  const info = await readFile(`/proc/self/fdinfo/${String(handle.fd)}`, "utf8");
  const match = /^mnt_id:\s*(\d+)$/mu.exec(info);
  if (match?.[1] === undefined) throw new Error("no mnt_id in fdinfo");
  return match[1];
}

/** An entry beneath a held folder; `parent` and `handle` stay open only until the walk moves on. */
export interface HeldEntry {
  readonly rel: string;
  readonly name: string;
  readonly kind: "file" | "folder" | "special";
  readonly parent: FileHandle;
  /** The opened folder, for kind "folder". */
  readonly handle?: FileHandle;
}

/**
 * Every entry beneath `dir` in path order, never following a symlink; a
 * folder is yielded, open, before its contents. Dot entries are skipped
 * unless `includeDot(rel)`; an invalid name, a path over 4096 bytes or an
 * unopenable folder is "special".
 */
export async function* heldEntries(
  dir: FileHandle,
  prefix: string,
  includeDot: (rel: string) => boolean,
): AsyncIterable<HeldEntry> {
  const children: { name: string; key: string; kind: "dir" | "file" | "special" }[] = [];
  const listing = await opendir(procPath(dir));
  for await (const dirent of listing) {
    const kind = dirent.isDirectory() ? "dir" : dirent.isFile() ? "file" : "special";
    children.push({ name: dirent.name, key: kind === "dir" ? `${dirent.name}/` : dirent.name, kind });
  }
  children.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const child of children) {
    const rel = prefix === "" ? child.name : `${prefix}/${child.name}`;
    const base = { rel, name: child.name, parent: dir };
    if (child.name.startsWith(".") && !includeDot(rel)) continue;
    // A path parseRel refuses (over 4096 bytes) could never be asked for: special, like an invalid name.
    if (!validSegment(child.name) || child.kind === "special" || parseRel(rel) !== rel) {
      yield { ...base, kind: "special" };
      continue;
    }
    if (child.kind === "file") {
      yield { ...base, kind: "file" };
      continue;
    }
    let sub: FileHandle | undefined;
    try {
      sub = await openFolder(dir, child.name);
    } catch (error) {
      const code = errorCode(error);
      if (code !== "ENOENT" && code !== "ENOTDIR") yield { ...base, kind: "special" };
      continue;
    }
    try {
      yield { ...base, kind: "folder", handle: sub };
      yield* heldEntries(sub, rel, includeDot);
    } finally {
      await closeQuietly(sub);
    }
  }
}
