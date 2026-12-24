/**
 * The last accepted configuration (R64): `<stateDir>/accepted-rules.json`,
 * the normalized `AcceptedConfig` of the last configuration a start
 * accepted. Trusted only when the folder and the file belong to the
 * server's user, no one else can write them, the file is no symlink, and
 * no other user can redirect any folder on stateDir's path (`judgeSteps`).
 */
import { randomBytes } from "node:crypto";
import { type FileHandle, mkdir, open, rename, unlink } from "node:fs/promises";
import type { Stats } from "node:fs";
import { join } from "node:path";

import type { Config } from "../contracts.js";
import { createFlags, privateReadFlags } from "../fs/flags.js";
import { GROUP_OTHER_WRITE, requireOwner } from "../fs/owner.js";
import { type FolderStat, folderStat, type TrustedWalk, walkTrusted } from "../fs/trusted-path.js";
import { type AcceptedConfig, canonicalJson, normalizeConfig } from "../policy/diff.js";
import { loadRules } from "../policy/rules.js";
import { errorCode } from "../resolver/fd.js";
import { isRecord } from "../policy/selectors.js";
import { uploadExtensions } from "../upload/types.js";

export const ACCEPTED_FILE = "accepted-rules.json";

/** The most folders `writeAccepted` creates for one stateDir. */
const MAX_LEVELS = 64;

/** The parts of a loaded configuration a start accepts. */
export function acceptedOf(config: Config): AcceptedConfig {
  return {
    ...config.accessSource,
    writes: config.writes,
    root: config.root,
    types: config.types,
    uploads: [...uploadExtensions(config.types, config.uploadTypes)].sort(),
    fileBytes: config.bounds.fileBytes,
    uploadBytes: Math.min(config.bounds.uploadBytes, config.bounds.fileBytes),
    responseBytes: config.bounds.responseBytes,
    requestBytes: config.bounds.requestBytes,
    origins: [...config.http.origins].sort(),
    cloudflare: { teamDomain: config.cloudflare.teamDomain, audience: config.cloudflare.audience },
  };
}

/** The accepted configuration, or undefined when none was accepted yet; throws when it is unsafe, unreadable or invalid. */
export async function readAccepted(stateDir: string, statOf: FolderStat = folderStat): Promise<AcceptedConfig | undefined> {
  const real = await realStateDir(stateDir, statOf);
  if (real === undefined) return undefined;
  const path = join(stateDir, ACCEPTED_FILE);
  // Outside the try, so a missing open flag is reported by name, not as "cannot read".
  const flags = privateReadFlags();
  let handle: FileHandle;
  try {
    handle = await open(join(real, ACCEPTED_FILE), flags);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    if (errorCode(error) === "ELOOP") throw new Error(`${path} is a symlink`, { cause: error });
    throw new Error(`${path}: cannot read`, { cause: error });
  }
  let text: string;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${path} is not a regular file`);
    // Another hard link, inside the vault say, would be another name to change the accepted state through.
    if (info.nlink > 1) throw new Error(`${path} has more than one link; remove the other names for the file`);
    requireOwner(info, path, GROUP_OTHER_WRITE, "writable by group or other; set mode 0600");
    text = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${path}: not JSON`);
  }
  const accepted = parseAccepted(value);
  if (accepted === undefined) throw new Error(`${path}: not a valid accepted configuration`);
  return accepted;
}

/** Records the configuration as accepted: written to a temporary file (0600) then renamed; the folder is created 0700. */
export async function writeAccepted(stateDir: string, config: AcceptedConfig, statOf: FolderStat = folderStat): Promise<void> {
  // Judge the folders that exist before creating one: a link in an exposed folder must not receive it.
  // One level at a time, each judged before descending: a link planted at the next name is refused, not followed.
  let walk = await walkStateDir(stateDir, statOf);
  for (let level = 0; "missing" in walk && level < MAX_LEVELS; level++) {
    try {
      await mkdir(walk.next, { mode: 0o700 });
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
    walk = await walkStateDir(stateDir, statOf);
  }
  if (!("real" in walk)) throw new Error(`${stateDir}: cannot read`);
  const real = walk.real;
  const path = join(real, ACCEPTED_FILE);
  const tmp = join(real, `.${ACCEPTED_FILE}.${randomBytes(8).toString("hex")}.tmp`);
  const handle = await open(tmp, createFlags(), 0o600);
  try {
    try {
      await handle.writeFile(`${canonicalJson(normalizeConfig(config))}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, path);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
  const folder = await open(real, "r");
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
}

/** The rule for stateDir's own folder: the server's user's, not writable by group or other. */
export function stateFolderRule(stateDir: string): (real: string, info: Stats) => void {
  return (_real, info) => {
    requireOwner(info, stateDir, GROUP_OTHER_WRITE, "writable by group or other; set mode 0700");
  };
}

/**
 * stateDir's real folder, or undefined when it does not exist. Every folder
 * and symbolic link on its path is judged (`walkTrusted`), those before a
 * missing component too, and the folder itself must be the server's user's
 * and not writable by group or other.
 */
async function realStateDir(stateDir: string, statOf: FolderStat): Promise<string | undefined> {
  const walk = await walkStateDir(stateDir, statOf);
  return "real" in walk ? walk.real : undefined;
}

function walkStateDir(stateDir: string, statOf: FolderStat): Promise<TrustedWalk> {
  return walkTrusted(
    stateDir,
    stateDir,
    "stateDir",
    statOf,
    (error) =>
      errorCode(error) === "ENOTDIR"
        ? new Error(`${stateDir} is not a folder`, { cause: error })
        : new Error(`${stateDir}: cannot read`, { cause: error }),
    stateFolderRule(stateDir),
  );
}

/**
 * The settings and a loadable rules document; roles and selectors may be
 * absent, as in a configuration. A state recorded before uploads, a bound
 * or origins lacks it, and reads as an empty set or a zero bound, so the
 * first start that sets it asks for an ack.
 */
function parseAccepted(value: unknown): AcceptedConfig | undefined {
  if (!isRecord(value)) return undefined;
  const {
    writes,
    root,
    types,
    uploads = [],
    fileBytes = 0,
    uploadBytes = 0,
    responseBytes = 0,
    requestBytes = 0,
    origins = [],
    cloudflare,
    ...rules
  } = value;
  if (typeof writes !== "boolean" || typeof root !== "string") return undefined;
  if (!isStrings(uploads) || !isStrings(origins)) return undefined;
  if (!isCount(fileBytes) || !isCount(uploadBytes) || !isCount(responseBytes) || !isCount(requestBytes)) return undefined;
  if (!isRecord(types) || !Object.values(types).every((type) => typeof type === "string")) return undefined;
  if (!isRecord(cloudflare) || Object.keys(cloudflare).length !== 2) return undefined;
  const { teamDomain, audience } = cloudflare;
  if (typeof teamDomain !== "string" || typeof audience !== "string") return undefined;
  if (!loadRules(rules).ok) return undefined;
  const doc = rules as unknown as Omit<
    AcceptedConfig,
    | "writes"
    | "root"
    | "types"
    | "uploads"
    | "fileBytes"
    | "uploadBytes"
    | "responseBytes"
    | "requestBytes"
    | "origins"
    | "cloudflare"
    | "roles"
    | "selectors"
  > &
    Partial<Pick<AcceptedConfig, "roles" | "selectors">>;
  return {
    ...doc,
    roles: doc.roles ?? {},
    selectors: doc.selectors ?? {},
    writes,
    root,
    types: types as Record<string, string>,
    uploads,
    fileBytes,
    uploadBytes,
    responseBytes,
    requestBytes,
    origins,
    cloudflare: { teamDomain, audience },
  };
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
