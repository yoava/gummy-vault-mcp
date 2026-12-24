import type { Stats } from "node:fs";
import { lstat, readlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

import { GROUP_OTHER_WRITE, requireOwner } from "./owner.js";

/** Lstats a folder or symbolic link on a trusted path; a test injects one to give it another owner. */
export type FolderStat = (path: string) => Promise<Stats>;

export const folderStat: FolderStat = (path) => lstat(path);

/** The most symbolic links a lookup follows, as Linux's MAXSYMLINKS. */
const MAX_LINKS = 40;

const STICKY = 0o1000;

/** Refuses a path that is not absolute: a lookup of it would start in the working folder, not at `/`. */
function requireAbsolute(folder: string, what: string): void {
  if (!isAbsolute(folder)) throw new Error(`${what} is not an absolute path`);
}

/** The steps a failed lookup passed before it failed, by its error. */
const passed = new WeakMap<object, Step[]>();

/** Where a lookup stood when it failed: the real folder it reached and the names left, the failing one first. */
const stopped = new WeakMap<object, { readonly real: string; readonly rest: readonly string[] }>();

/** A folder or symbolic link a lookup passed, in lookup order. */
export interface Step {
  readonly path: string;
  readonly info: Stats;
}

/**
 * Every folder and symbolic link a lookup of the absolute `folder` passes,
 * each by lstat, ending with the real folder; `..` steps back along the
 * real path, as the kernel does after a link. Throws the failed lstat's
 * error, or one with code ELOOP or ENOTDIR; `passedSteps` gives the steps
 * passed before it failed.
 */
export async function lookupSteps(folder: string, statOf: FolderStat): Promise<Step[]> {
  requireAbsolute(folder, folder);
  const steps: Step[] = [];
  const where = { real: "/", rest: [] as string[] };
  try {
    return await walk(folder, statOf, steps, where);
  } catch (error) {
    if (typeof error === "object" && error !== null) {
      passed.set(error, steps);
      stopped.set(error, where);
    }
    throw error;
  }
}

/** The steps a lookup passed before `error` stopped it; none for another error. */
export function passedSteps(error: unknown): readonly Step[] {
  return (typeof error === "object" && error !== null ? passed.get(error) : undefined) ?? [];
}

/** The real folder and names left of a lookup that `error` stopped; undefined for another error. */
function stoppedAt(error: unknown): { readonly real: string; readonly rest: readonly string[] } | undefined {
  return typeof error === "object" && error !== null ? stopped.get(error) : undefined;
}

async function walk(folder: string, statOf: FolderStat, steps: Step[], where: { real: string; rest: string[] }): Promise<Step[]> {
  steps.push({ path: "/", info: await statOf("/") });
  const pending = folder.split("/");
  let current = "/";
  let links = 0;
  for (let name = pending.shift(); name !== undefined; name = pending.shift()) {
    if (name === "" || name === ".") continue;
    if (name === "..") {
      current = dirname(current);
      where.real = current;
      continue;
    }
    where.real = current;
    where.rest = [name, ...pending];
    const next = `${current === "/" ? "" : current}/${name}`;
    const info = await statOf(next);
    steps.push({ path: next, info });
    if (info.isSymbolicLink()) {
      if (++links > MAX_LINKS) throw Object.assign(new Error(`${next}: too many symbolic links`), { code: "ELOOP" });
      const target = await readlink(next);
      pending.unshift(...target.split("/"));
      if (target.startsWith("/")) current = "/";
      continue;
    }
    if (!info.isDirectory()) throw Object.assign(new Error(`${next} is not a folder`), { code: "ENOTDIR" });
    current = next;
    where.real = current;
  }
  // `..` may end the lookup at a folder passed earlier: end with it, so the real folder is last.
  const last = steps.findLast((step) => step.path === current);
  if (last !== undefined && last !== steps.at(-1)) steps.push(last);
  return steps;
}

/**
 * Judges a lookup's steps (PRD-001 R9, R47) and returns the real folder.
 * Like OpenSSH's StrictModes, every folder the lookup passed, from `/` to
 * the real folder and the folders holding each symbolic link on the way,
 * must be owned by the server's user or root and not writable by group or
 * other; a folder above the real one may be writable by others when it is
 * sticky, its owner checked the same way. Each symbolic link on the way
 * must be the user's or root's, so one another user planted in a sticky
 * folder is refused, and a platform link such as macOS /var or /etc is
 * followed. Because no other user can change any folder passed, the real
 * folder cannot be swapped between this check and an open of a path in it.
 *
 * Throws a one-line refusal naming `what`, the folder or link, and the fix,
 * where `noun` names what to move. `judgeReal` judges the real folder; by
 * default, as the folder of a file: the user's or root's, not writable by
 * group or other.
 */
export function judgeSteps(
  steps: readonly Step[],
  what: string,
  noun: string,
  judgeReal: (real: string, info: Stats) => void = (real, info) => {
    requireOwner(info, `${what}: its folder ${real}`, GROUP_OTHER_WRITE, `writable by group or other; move ${noun} to a folder only its owner may write`, "user or root");
  },
): string {
  const real = steps.at(-1)?.path ?? "/";
  for (const { path: at, info } of steps.toReversed()) {
    if (info.isSymbolicLink()) requireOwner(info, `${what}: symbolic link ${at} on its path`, 0, "", "user or root");
    else if (at === real) judgeReal(real, info);
    else requireAbove(info, at, what, noun);
  }
  return real;
}

/** A folder the lookup passed through: the user's or root's, and not writable by group or other unless sticky. */
function requireAbove(info: Stats, at: string, what: string, noun: string): void {
  // A folder the server's user does not own (root's, such as /var/log) is not theirs to chmod.
  const fix = info.uid === process.getuid?.() ? `remove that access (chmod go-w) or move ${noun}` : `move ${noun} to a folder only its owner may write, and never chmod a system folder such as /var/log`;
  requireOwner(info, `${what}: folder ${at} on its path`, (info.mode & STICKY) === 0 ? GROUP_OTHER_WRITE : 0, `writable by group or other without the sticky bit; ${fix}`, "user or root");
}

/**
 * Judges the steps a lookup passed before `error` stopped it, each as a
 * folder above the one it did not reach, so an unsafe folder is reported
 * before a missing name below it.
 */
export function judgePassed(error: unknown, what: string, noun: string): void {
  judgeSteps(passedSteps(error), what, noun, (real, info) => {
    requireAbove(info, real, what, noun);
  });
}

/**
 * The outcome of `walkTrusted`: the judged real folder, or the error that
 * named a missing component. `location` is what was judged: the real
 * folder, or the judged real prefix joined with the missing names; `next`
 * is the first missing folder, the one to create next.
 */
export type TrustedWalk =
  | { readonly real: string; readonly location: string }
  | { readonly missing: Error; readonly location: string; readonly next: string };

/**
 * Looks up and judges `folder`. When a component is missing, the steps
 * passed before it are judged first (each as a folder above the one to be
 * created), then `missing` is returned. Another lookup error becomes
 * `fail(error)`; a refusal is thrown as `judgeSteps` throws it.
 */
export async function walkTrusted(
  folder: string,
  what: string,
  noun: string,
  statOf: FolderStat,
  fail: (error: unknown) => Error,
  judgeReal?: (real: string, info: Stats) => void,
): Promise<TrustedWalk> {
  requireAbsolute(folder, `${what}: ${folder}`);
  let steps: Step[];
  try {
    steps = await lookupSteps(folder, statOf);
  } catch (error) {
    const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
    // A file or a link loop is not reported before an unsafe folder above it (TASK-032).
    if (code === "ENOTDIR" || code === "ELOOP") judgePassed(error, what, noun);
    if (!(error instanceof Error) || code !== "ENOENT") throw fail(error);
    judgePassed(error, what, noun);
    const at = stoppedAt(error);
    const rest = (at?.rest ?? []).filter((name) => name !== "" && name !== ".");
    // The kernel cannot resolve `..` after a folder that does not exist; folding it lexically would name another place.
    if (rest.includes("..")) throw new Error(`${what}: ${folder} has .. after a missing folder`, { cause: error });
    const real = at?.real ?? "/";
    return { missing: error, location: join(real, ...rest), next: join(real, rest[0] ?? "") };
  }
  const real = judgeSteps(steps, what, noun, judgeReal);
  return { real, location: real };
}
