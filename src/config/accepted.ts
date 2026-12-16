/**
 * The last accepted access rules (R64): `<stateDir>/accepted-rules.json`,
 * the normalized RulesDocument of the last configuration a start accepted.
 */
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

import type { RulesDocument } from "../contracts.js";
import { canonicalJson, normalizeRules } from "../policy/diff.js";
import { loadRules } from "../policy/rules.js";

export const ACCEPTED_FILE = "accepted-rules.json";

/** The accepted rules, or undefined when none were accepted yet; throws when the file is unreadable or not valid rules. */
export async function readAccepted(stateDir: string): Promise<RulesDocument | undefined> {
  const path = join(stateDir, ACCEPTED_FILE);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`${path}: cannot read`, { cause: error });
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${path}: not JSON`);
  }
  if (!loadRules(value).ok) throw new Error(`${path}: not a valid rules document`);
  const doc = value as Partial<RulesDocument> & Pick<RulesDocument, "principals" | "rules">;
  return { ...doc, roles: doc.roles ?? {}, selectors: doc.selectors ?? {} };
}

/** Records the rules as accepted: written to a temporary file (0600) then renamed; the folder is created 0700. */
export async function writeAccepted(stateDir: string, rules: RulesDocument): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, ACCEPTED_FILE);
  const tmp = join(stateDir, `.${ACCEPTED_FILE}.${randomBytes(8).toString("hex")}.tmp`);
  const handle = await open(tmp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(`${canonicalJson(normalizeRules(rules))}\n`);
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
