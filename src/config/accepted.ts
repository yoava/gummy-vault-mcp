/**
 * The last accepted configuration (R64): `<stateDir>/accepted-rules.json`,
 * the normalized `AcceptedConfig` of the last configuration a start
 * accepted. Trusted only when the folder and the file belong to the
 * server's user, no one else can write them, and the file is no symlink.
 */
import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { type FileHandle, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

import type { Config } from "../contracts.js";
import { createFlags, privateReadFlags } from "../fs/flags.js";
import { requireOwner } from "../fs/owner.js";
import { type AcceptedConfig, canonicalJson, normalizeConfig } from "../policy/diff.js";
import { loadRules } from "../policy/rules.js";
import { errorCode } from "../resolver/fd.js";
import { isRecord } from "../policy/selectors.js";
import { uploadExtensions } from "../upload/types.js";

export const ACCEPTED_FILE = "accepted-rules.json";

const GROUP_OTHER_WRITE = 0o022;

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
export async function readAccepted(stateDir: string): Promise<AcceptedConfig | undefined> {
  const folder = await stat(stateDir).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return undefined;
    throw new Error(`${stateDir}: cannot read`, { cause: error });
  });
  if (folder === undefined) return undefined;
  requireFolder(folder, stateDir);
  const path = join(stateDir, ACCEPTED_FILE);
  // Outside the try, so a missing open flag is reported by name, not as "cannot read".
  const flags = privateReadFlags();
  let handle: FileHandle;
  try {
    handle = await open(path, flags);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    if (errorCode(error) === "ELOOP") throw new Error(`${path} is a symlink`, { cause: error });
    throw new Error(`${path}: cannot read`, { cause: error });
  }
  let text: string;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${path} is not a regular file`);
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
export async function writeAccepted(stateDir: string, config: AcceptedConfig): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  requireFolder(await stat(stateDir), stateDir);
  const path = join(stateDir, ACCEPTED_FILE);
  const tmp = join(stateDir, `.${ACCEPTED_FILE}.${randomBytes(8).toString("hex")}.tmp`);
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
  const folder = await open(stateDir, "r");
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
}

function requireFolder(info: Stats, stateDir: string): void {
  if (!info.isDirectory()) throw new Error(`${stateDir} is not a folder`);
  requireOwner(info, stateDir, GROUP_OTHER_WRITE, "writable by group or other; set mode 0700");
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
