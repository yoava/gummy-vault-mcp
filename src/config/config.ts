import type { Stats } from "node:fs";
import { type FileHandle, lstat, open, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { type Document, isScalar, parseDocument } from "yaml";
import type { AccessRules, Bounds, Config, Grant, Permission, RulesDocument } from "../contracts.js";
import {
  listenTarget,
  SOCKET_GROUP_REQUIRED,
  SOCKET_MODE_TOO_OPEN,
  type SocketHost,
  socketGroupProblem,
  socketGroupRequired,
  socketModeTooOpen,
} from "../http/listen.js";
import { type GroupLookup, groupNameProblem, lookupGroup, MAX_GID } from "../http/socket-group.js";
import { loadRules } from "../policy/rules.js";
import { GROUP_OTHER_WRITE, oneLinkProblem, requireOwner } from "../fs/owner.js";
import { hostRootType, type RootType } from "../fs/root-type.js";
import { uploadProblem } from "../upload/types.js";
import { errorCode } from "../resolver/fd.js";
import { privateReadFlags } from "../fs/flags.js";
import { type FolderStat, folderStat, judgePassed, judgeSteps, lookupSteps, walkTrusted } from "../fs/trusted-path.js";
import { ACCEPTED_FILE, stateFolderRule } from "./accepted.js";
import { fold } from "../view/fold.js";
import { patternProblem } from "../view/grants.js";
import { CONVERTED_WARNING, migrateGrants } from "./migrate.js";

/** Refusal to start (R9): every problem found, one per line, naming the field. */
export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`invalid configuration:\n${problems.join("\n")}`);
    this.name = "ConfigError";
  }
}

const MiB = 1024 * 1024;

export const DEFAULT_BOUNDS: Bounds = {
  // Fits a maximal upload: base64 of 2 MiB is 2,796,204 bytes, leaving 349,524 for the JSON-RPC envelope and path.
  requestBytes: 3 * MiB,
  fileBytes: 8 * MiB,
  uploadBytes: 2 * MiB,
  responseBytes: 4 * MiB,
  searchFiles: 50_000,
  searchBytes: 512 * MiB,
  listEntries: 5_000,
  timeMs: 15_000,
};

export const DEFAULT_TYPES: Readonly<Record<string, string>> = {
  md: "text/markdown",
  txt: "text/plain",
  canvas: "application/json",
  json: "application/json",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
};

/** Longest delay a Node timer takes; a longer one fires after 1 ms, or throws past 32 bits. */
const MAX_TIME_MS = 2 ** 31 - 1;

const MAX_CONFIG_BYTES = MiB;
const PERMISSIONS: readonly Permission[] = ["list", "search", "read", "create", "edit", "move", "delete", "*"];

type Fields = Record<string, unknown>;

/** Collects problems while reading one YAML value tree. */
class Reader {
  readonly problems: string[] = [];

  problem(path: string, message: string): void {
    this.problems.push(`${path}: ${message}`);
  }

  object(value: unknown, path: string, allowed: readonly string[]): Fields | undefined {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      {
      this.problem(path, "must be a mapping");
      return undefined;
    }
    }
    const fields = value as Fields;
    for (const key of Object.keys(fields)) {
      if (!allowed.includes(key)) this.problem(path === "" ? key : `${path}.${key}`, "unknown key");
    }
    return fields;
  }

  string(value: unknown, path: string, check?: (s: string) => string | undefined): string | undefined {
    if (typeof value !== "string" || value === "") {
      this.problem(path, "must be a non-empty string");
      return undefined;
    }
    const error = check?.(value);
    if (error === undefined) return value;
    this.problem(path, error);
    return undefined;
  }

  integer(value: unknown, path: string, min: number, max: number): number | undefined {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
      {
      this.problem(path, `must be an integer from ${String(min)} to ${String(max)}`);
      return undefined;
    }
    }
    return value;
  }

  boolean(value: unknown, path: string): boolean | undefined {
    if (typeof value === "boolean") return value;
    this.problem(path, "must be true or false");
    return undefined;
  }

  strings(value: unknown, path: string, check?: (s: string) => string | undefined): string[] | undefined {
    if (!Array.isArray(value)) {
      this.problem(path, "must be a list");
      return undefined;
    }
    const items: unknown[] = value;
    const out = items.map((item, index) => this.string(item, `${path}[${String(index)}]`, check));
    return out.every((item) => item !== undefined) ? out : undefined;
  }

  /** P2 options: accepted only empty, so a rule the server cannot enforce is never silently ignored. */
  unsupported(value: unknown, path: string): void {
    if (value === undefined) return;
    if (!Array.isArray(value) || value.length > 0) this.problem(path, "not supported in this release; leave it empty");
  }
}

/** How the file's `http.socketMode` must be written, and whether the number it is written as is misread. */
interface ModeSource {
  readonly form: string;
  readonly misread: boolean;
}

const MODE_RANGE = "http.socketMode: must be a permission mode from 0 to 0o777, written as";
const MODE_1_2: ModeSource = { form: `${MODE_RANGE} 0o660 is: 0660 and 660 are read as decimal numbers`, misread: false };

/** A number written with a leading zero: YAML 1.2 reads it as decimal though it looks octal. */
const LEADING_ZERO = /^[-+]?0_*[0-9]/u;

/** What a `%YAML 1.1` document reads as octal. */
const OCTAL_1_1 = /^[-+]?0[0-7_]+$/u;

/** Only the source text shows a leading zero: 0400 would load as 400, which is 0o620. */
function modeSource(doc: Document): ModeSource {
  const yaml11 = doc.directives?.yaml.version === "1.1";
  const node = doc.getIn(["http", "socketMode"], true);
  const source = isScalar(node) ? (node.source ?? "") : "";
  return {
    form: yaml11 ? `${MODE_RANGE} 0660 is under %YAML 1.1` : MODE_1_2.form,
    misread: LEADING_ZERO.test(source) && !(yaml11 && OCTAL_1_1.test(source)),
  };
}

const absolute = (s: string): string | undefined => (isAbsolute(s) ? undefined : "must be an absolute path");

/** An exact URL path: `/` then segments of unreserved characters, none `.` or `..`, no trailing slash. */
function mcpPath(s: string): string | undefined {
  if (s.length > 256) return "must be at most 256 characters";
  return /^(?:\/[A-Za-z0-9._~-]+)+$/u.test(s) && !s.split("/").some((segment) => segment === "." || segment === "..")
    ? undefined
    : "must be a path such as /mcp: segments of letters, digits, '.', '_', '~' or '-'";
}

/** Characters JSON leaves raw that still break or disguise a line: DEL, C1 controls, line and paragraph separators, bidirectional controls. */
const RAW_IN_JSON = /[\u007f-\u009f\u2028\u2029\p{Bidi_Control}]/gu;

/** `text` quoted for one line of operator output: no character in it can split the line, drive a terminal or reorder what is shown. */
function quotedLine(text: string): string {
  return JSON.stringify(text).replace(RAW_IN_JSON, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** What is wrong with an `http.paths` list, checked the same at config read and at start. */
export function mcpPathsProblem(paths: readonly unknown[]): string | undefined {
  if (paths.length === 0) return "must name at least one path";
  for (let i = 0; i < paths.length; i += 1) {
    const path = paths[i];
    if (typeof path !== "string") return "must be a list of strings";
    const problem = mcpPath(path);
    if (problem !== undefined) return `${quotedLine(path.slice(0, 40))}: ${problem}`;
  }
  return new Set(paths).size === paths.length ? undefined : "must not repeat a path";
}

function httpsOrigin(s: string): string | undefined {
  try {
    const url = new URL(s);
    return url.protocol === "https:" && url.origin === s.replace(/\/$/u, "") && url.username === ""
      ? undefined
      : "must be an https origin with no path";
  } catch {
    return "must be a URL";
  }
}

function readBounds(r: Reader, value: unknown): Bounds | undefined {
  if (value === undefined) return DEFAULT_BOUNDS;
  const fields = r.object(value, "bounds", Object.keys(DEFAULT_BOUNDS));
  if (fields === undefined) return undefined;
  const out: Record<string, number | undefined> = {};
  for (const [key, fallback] of Object.entries(DEFAULT_BOUNDS) as [keyof Bounds, number][]) {
    const given: unknown = fields[key];
    out[key] = given === undefined ? fallback : r.integer(given, `bounds.${key}`, 1, key === "timeMs" ? MAX_TIME_MS : Number.MAX_SAFE_INTEGER);
  }
  return Object.values(out).every((v) => v !== undefined) ? (out as unknown as Bounds) : undefined;
}

function readTypes(r: Reader, value: unknown): Record<string, string> | undefined {
  if (value === undefined) return { ...DEFAULT_TYPES };
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
      r.problem("types", "must be a mapping");
      return undefined;
    }
  const out: Record<string, string> = {};
  for (const [extension, mediaType] of Object.entries(value as Fields)) {
    if (!/^[a-z0-9]+$/u.test(extension)) {
      r.problem(`types.${extension}`, "extension must be lowercase letters and digits, without a dot");
      continue;
    }
    const type = r.string(mediaType, `types.${extension}`, (s) =>
      /^[a-z]+\/[a-z0-9][a-z0-9.+-]*$/u.test(s) ? undefined : "must be a lowercase media type such as text/markdown",
    );
    if (type !== undefined) out[extension] = type;
  }
  if (Object.keys(out).length === 0) r.problem("types", "must name at least one type");
  return out;
}

/** `uploadTypes`: extensions of the built-in upload allowlist that `types` maps to one of their media types; empty turns uploads off. */
function readUploadTypes(r: Reader, value: unknown, types: Readonly<Record<string, string>> | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    r.problem("uploadTypes", "must be a list");
    return undefined;
  }
  const items: unknown[] = value;
  const out = items.map((item, index) =>
    r.string(item, `uploadTypes[${String(index)}]`, (extension) => (types === undefined ? undefined : uploadProblem(types, extension))),
  );
  return out.every((item) => item !== undefined) ? out : undefined;
}

function readGrants(r: Reader, value: unknown): Grant[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
      r.problem("grants", "must be a list");
      return undefined;
    }
  const items: unknown[] = value;
  const grants = items.map((item, index): Grant | undefined => {
    const path = `grants[${String(index)}]`;
    const fields = r.object(item, path, ["issuer", "subject", "email", "tools", "paths"]);
    if (fields === undefined) return undefined;
    const issuer = r.string(fields.issuer, `${path}.issuer`, httpsOrigin);
    if ((fields.subject === undefined) === (fields.email === undefined)) {
      r.problem(path, "must name exactly one of subject or email");
      return undefined;
    }
    const subject = fields.subject === undefined ? undefined : r.string(fields.subject, `${path}.subject`);
    const email = fields.email === undefined ? undefined : r.string(fields.email, `${path}.email`);
    const tools = r.strings(fields.tools, `${path}.tools`, (s) =>
      (PERMISSIONS as readonly string[]).includes(s) ? undefined : `must be one of ${PERMISSIONS.join(", ")}`,
    );
    if (tools?.length === 0) r.problem(`${path}.tools`, "must name at least one tool");
    const paths = r.strings(fields.paths, `${path}.paths`, patternProblem);
    if (paths?.length === 0) r.problem(`${path}.paths`, "must name at least one path pattern");
    if (issuer === undefined || tools === undefined || paths === undefined) return undefined;
    const base = { issuer, tools: tools as Permission[], paths };
    if (subject !== undefined) return { ...base, subject };
    return email === undefined ? undefined : { ...base, email };
  });
  return grants.every((g) => g !== undefined) ? grants : undefined;
}

const RULE_KEYS = ["principals", "roles", "selectors", "rules"];

interface Access {
  readonly access: AccessRules;
  readonly accessSource: RulesDocument;
  readonly warnings: readonly string[];
  readonly usesGitCrypt: boolean;
}

/**
 * Access rules (ADR-003) from the top-level rule keys, or converted from
 * 0.1 `grants` with a warning (R30); the two formats never mix. Neither
 * present is an empty rule set: no caller has access.
 */
function readAccess(r: Reader, top: Fields, grants: readonly Grant[] | undefined): Access | undefined {
  const present = RULE_KEYS.filter((key) => top[key] !== undefined);
  if (top.grants !== undefined && present.length > 0) {
    r.problem("grants", `cannot be combined with ${present.join(", ")}; use access rules only`);
    return undefined;
  }
  let source: RulesDocument;
  const warnings: string[] = [];
  if (present.length > 0) {
    source = {
      principals: top.principals,
      roles: top.roles === undefined ? {} : top.roles,
      selectors: top.selectors === undefined ? {} : top.selectors,
      rules: top.rules,
    } as RulesDocument;
  } else {
    if (grants === undefined) return undefined;
    const migration = migrateGrants(grants);
    if (!migration.ok) {
      r.problems.push(...migration.problems);
      return undefined;
    }
    source = migration.rules;
    if (top.grants !== undefined) warnings.push(CONVERTED_WARNING, ...migration.warnings);
  }
  const loaded = loadRules(source);
  if (!loaded.ok) {
    r.problems.push(...loaded.problems.map((problem) => (present.length > 0 ? problem : `grants (converted): ${problem}`)));
    return undefined;
  }
  return { access: loaded.rules, accessSource: source, warnings: [...warnings, ...loaded.warnings], usesGitCrypt: loaded.usesGitCrypt };
}

/** `http.socketGroup` (W93): a gid when a number, a group name when a string. */
function readSocketGroup(r: Reader, value: unknown): string | number | undefined {
  if (typeof value === "number") return r.integer(value, "http.socketGroup", 0, MAX_GID);
  if (typeof value === "string" && value !== "") return r.string(value, "http.socketGroup", groupNameProblem);
  r.problem("http.socketGroup", "must be a group name or a gid");
  return undefined;
}

function readSocketMode(r: Reader, value: unknown, mode: ModeSource): number | undefined {
  if (!mode.misread && typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0o777) return value;
  r.problems.push(mode.form);
  return undefined;
}

function readHttp(r: Reader, value: unknown, mode: ModeSource): Config["http"] | undefined {
  const fields = r.object(value, "http", ["socket", "socketMode", "socketGroup", "host", "port", "allowNonLoopback", "origins", "paths"]);
  if (fields === undefined) return undefined;
  const socket = fields.socket === undefined ? undefined : r.string(fields.socket, "http.socket", absolute);
  const socketMode = fields.socketMode === undefined ? 0o600 : readSocketMode(r, fields.socketMode, mode);
  const socketGroup = fields.socketGroup === undefined ? undefined : readSocketGroup(r, fields.socketGroup);
  const host = fields.host === undefined ? undefined : r.string(fields.host, "http.host");
  const port = fields.port === undefined ? undefined : r.integer(fields.port, "http.port", 1, 65_535);
  const allowNonLoopback =
    fields.allowNonLoopback === undefined ? false : r.boolean(fields.allowNonLoopback, "http.allowNonLoopback");
  const origins = fields.origins === undefined ? [] : r.strings(fields.origins, "http.origins", httpsOrigin);
  const paths = fields.paths === undefined ? ["/mcp"] : r.strings(fields.paths, "http.paths", mcpPath);
  const pathsProblem = paths === undefined ? undefined : mcpPathsProblem(paths);
  if (pathsProblem !== undefined) r.problems.push(`http.paths: ${pathsProblem}`);
  if (socketMode === undefined || allowNonLoopback === undefined || origins === undefined || paths === undefined) return undefined;
  if (fields.socketGroup !== undefined && socketGroup === undefined) return undefined;
  return {
    ...(socket === undefined ? {} : { socket }),
    socketMode,
    ...(socketGroup === undefined ? {} : { socketGroup }),
    ...(host === undefined ? {} : { host }),
    ...(port === undefined ? {} : { port }),
    allowNonLoopback,
    origins,
    paths,
  };
}

/**
 * Validates parsed YAML strictly (R47, R9): unknown keys, wrong types and
 * P2 options are errors; omitted bounds and types take their defaults.
 * `root` is checked as absolute here and realpath'd by `loadConfig`.
 */
export function validateConfig(value: unknown, mode: ModeSource = MODE_1_2): Config {
  const r = new Reader();
  const top = r.object(value, "", [
    "root",
    "include",
    "exclude",
    "types",
    "uploadTypes",
    "frontmatter",
    "tags",
    "bounds",
    "audit",
    "http",
    "cloudflare",
    "grants",
    ...RULE_KEYS,
    "stateDir",
    "ack",
    "writes",
  ]);
  if (top === undefined) throw new ConfigError(r.problems);
  const root = r.string(top.root, "root", absolute);
  for (const key of ["include", "exclude", "frontmatter", "tags"]) r.unsupported(top[key], key);
  const types = readTypes(r, top.types);
  const uploadTypes = readUploadTypes(r, top.uploadTypes, types);
  const bounds = readBounds(r, top.bounds);
  const auditFields = r.object(top.audit, "audit", ["file", "keyFile"]);
  const audit = auditFields && {
    file: r.string(auditFields.file, "audit.file", absolute),
    keyFile: r.string(auditFields.keyFile, "audit.keyFile", absolute),
  };
  const http = readHttp(r, top.http, mode);
  const cfFields = r.object(top.cloudflare, "cloudflare", ["teamDomain", "audience"]);
  const cloudflare = cfFields && {
    teamDomain: r.string(cfFields.teamDomain, "cloudflare.teamDomain", httpsOrigin),
    audience: r.string(cfFields.audience, "cloudflare.audience"),
  };
  const grants = readGrants(r, top.grants);
  const access = readAccess(r, top, grants);
  const stateDir = top.stateDir === undefined ? undefined : r.string(top.stateDir, "stateDir", absolute);
  const ack = top.ack === undefined ? undefined : r.string(top.ack, "ack");
  const writes = top.writes === undefined ? false : r.boolean(top.writes, "writes");
  if (http !== undefined && cloudflare?.teamDomain !== undefined && cloudflare.audience !== undefined) {
    try {
      listenTarget({ http, cloudflare: { teamDomain: cloudflare.teamDomain, audience: cloudflare.audience } });
    } catch (error) {
      r.problems.push(error instanceof Error ? error.message : "http: invalid listen address");
    }
  }
  if (
    r.problems.length > 0 ||
    root === undefined ||
    types === undefined ||
    bounds === undefined ||
    audit?.file === undefined ||
    audit.keyFile === undefined ||
    http === undefined ||
    cloudflare?.teamDomain === undefined ||
    cloudflare.audience === undefined ||
    grants === undefined ||
    access === undefined ||
    writes === undefined
  ) {
    throw new ConfigError(r.problems.length > 0 ? r.problems : ["configuration incomplete"]);
  }
  return {
    root,
    include: [],
    exclude: [],
    types,
    // A 0.1 file had no uploads; it keeps none until the owner lists them.
    ...(uploadTypes === undefined ? (top.grants === undefined ? {} : { uploadTypes: [] }) : { uploadTypes }),
    frontmatter: [],
    tags: [],
    bounds,
    audit: { file: audit.file, keyFile: audit.keyFile },
    http,
    cloudflare: { teamDomain: cloudflare.teamDomain.replace(/\/$/u, ""), audience: cloudflare.audience },
    ...access,
    ...(stateDir === undefined ? {} : { stateDir }),
    ...(ack === undefined ? {} : { ack }),
    ...(top.grants === undefined ? {} : { legacyGrants: grants }),
    writes,
  };
}

/** Parses one YAML document; duplicate keys, aliases and any YAML error or warning refuse it. */
export function parseConfig(text: string): Config {
  const doc = parseDocument(text, { uniqueKeys: true, prettyErrors: false });
  const problems = [...doc.errors, ...doc.warnings].map((e) => `yaml: ${e.message.split("\n")[0] ?? ""}`);
  if (problems.length > 0) throw new ConfigError(problems);
  let value: unknown;
  try {
    value = doc.toJS({ maxAliasCount: 0 });
  } catch (error) {
    throw new ConfigError([`yaml: ${error instanceof Error ? error.message : "unreadable"}`]);
  }
  return validateConfig(value, modeSource(doc));
}

/** A configuration file's text and the identity of the file it was read from. */
export interface ConfigFile {
  readonly path: string;
  readonly text: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

/** Stats an opened configuration file for its owner check; a test injects one to give the file another owner. */
export type DescriptorStat = (handle: FileHandle) => Promise<Stats>;

export const descriptorStat: DescriptorStat = (handle) => handle.stat();

export { type FolderStat, folderStat } from "../fs/trusted-path.js";

/**
 * Reads a configuration file: a regular file of bounded size, valid UTF-8,
 * through one handle. With `owned` (R9, R47), a symlink as the last
 * component, a path another user could redirect (`safeFolder`), and a file
 * another user owns or group or other may write are refused, the file on
 * the handle its text is read from: a file someone else can change or
 * replace could change the server's access, and a note the server writes
 * for a caller is a file the server's user owns.
 */
export async function openConfig(path: string, owned: DescriptorStat | false, folderOf: FolderStat = folderStat): Promise<ConfigFile> {
  // Outside the catch, so a missing open flag is reported by name, not as "cannot open".
  const flags = owned === false ? "r" : privateReadFlags();
  const target = owned === false ? path : await safeFolder(path, folderOf);
  const handle = await open(target, flags).catch((error: unknown) => {
    const code = errorCode(error);
    if (owned !== false && (code === "ELOOP" || code === "EMLINK")) {
      throw new ConfigError([`${path} is a symbolic link; give the path of the file itself`]);
    }
    throw new ConfigError([`${path}: cannot open`]);
  });
  const file = await readOpened(handle, path, owned).catch(async (error: unknown) => {
    // A close that fails too must not replace the refusal.
    await handle.close().catch(() => undefined);
    throw error;
  });
  await handle.close();
  return file;
}

/** `openConfig`'s checks and read on the opened handle. */
async function readOpened(handle: FileHandle, path: string, owned: DescriptorStat | false): Promise<ConfigFile> {
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size > BigInt(MAX_CONFIG_BYTES)) {
      throw new ConfigError([`${path}: must be a regular file of at most ${String(MAX_CONFIG_BYTES)} bytes`]);
    }
    if (owned !== false) {
      // A program writing in the vault outside the server could change the file through such a name.
      if (info.nlink > 1n) throw new ConfigError([oneLinkProblem(path)]);
      const owner = await owned(handle);
      ownerCheck(() => {
        requireOwner(owner, path, GROUP_OTHER_WRITE, "writable by group or other; set mode 0600");
      });
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(await handle.readFile());
    return { path, text, dev: info.dev, ino: info.ino };
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    // Only the decoder's refusal is a text problem; a failed stat or read is the file system's.
    if (errorCode(error) === "ERR_ENCODING_INVALID_ENCODED_DATA") throw new ConfigError([`${path}: not readable UTF-8`]);
    throw new ConfigError([`${path}: cannot be read (${errorCode(error) ?? "file-system error"})`]);
  }
}

/** Lookup errors that carry the folders passed before them (`lookupSteps`). */
const STOPPED: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "ELOOP"]);

/**
 * The path to open for a checked configuration read: its real folder joined
 * with its last component, every folder and symbolic link a lookup of the
 * folder passes judged (`judgeSteps`). The open takes the resolved path,
 * free of symbolic links but the last component, which O_NOFOLLOW refuses.
 */
async function safeFolder(path: string, statOf: FolderStat): Promise<string> {
  const leaf = basename(path);
  if (leaf === "" || path.endsWith("/")) throw new ConfigError([`${path}: cannot open`]);
  // process.cwd() throws when the working folder is gone: inside the chain, so the catch maps it.
  const steps = await Promise.resolve()
    .then(() => lookupSteps(isAbsolute(path) ? dirname(path) : `${process.cwd()}/${dirname(path)}`, statOf))
    .catch((error: unknown) => {
      // A missing name, a file or a link loop is not reported before an unsafe folder above it (TASK-032).
      if (STOPPED.has(errorCode(error) ?? "")) {
        ownerCheck(() => {
          judgePassed(error, path, "the file");
        });
      }
      throw new ConfigError([`${path}: cannot open`]);
    });
  const real = ownerCheck(() => judgeSteps(steps, path, "the file"));
  return `${real === "/" ? "" : real}/${leaf}`;
}

/** Runs an owner check, its refusal turned into a one-line configuration error. */
function ownerCheck<T>(check: () => T): T {
  try {
    return check();
  } catch (error) {
    throw new ConfigError([error instanceof Error ? error.message : String(error)]);
  }
}

/** The configuration file's text, read without the owner check (`diff`, `migrate-config`). */
export async function readConfigText(path: string): Promise<string> {
  return (await openConfig(path, false)).text;
}

/** `config` with the root realpath'd when it exists, so a comparison sees the root a start would serve (R64). */
export async function withResolvedRoot(config: Config): Promise<Config> {
  return { ...config, root: await realpath(config.root).catch(() => config.root) };
}

/** Reads and validates a configuration file, root realpath'd, without checking the filesystem it names (`diff`). */
export async function readConfigResolved(path: string): Promise<Config> {
  return withResolvedRoot(parseConfig(await readConfigText(path)));
}

/** A file's identity: its device and inode, from bigint stats. */
export interface Identity {
  readonly dev: bigint;
  readonly ino: bigint;
}

/** Stats a path, following symlinks; injectable so a test can give another spelling the root's identity. */
export type IdentityOf = (path: string) => Promise<Identity>;

export const statIdentity: IdentityOf = (path) => stat(path, { bigint: true });

/**
 * Reads the configuration file at start (R47); refuses on any problem (R9),
 * every `openConfig` owner refusal and a root on a filesystem `rootType`
 * refuses included.
 */
export async function loadConfig(
  path: string,
  identityOf: IdentityOf = statIdentity,
  rootType: RootType = hostRootType,
  ownerStat: DescriptorStat = descriptorStat,
  folderOf: FolderStat = folderStat,
  groupOf: GroupLookup = lookupGroup,
  socketHost?: SocketHost,
): Promise<Config> {
  const read = await openConfig(path, ownerStat, folderOf);
  const config = parseConfig(read.text);
  let root: string;
  let rootId: Identity;
  try {
    root = await exactRealpath(config.root);
    const info = await stat(root, { bigint: true });
    if (!info.isDirectory()) throw new Error("not a folder");
    rootId = info;
  } catch {
    throw new ConfigError(["root: must be an existing folder"]);
  }
  const problems: string[] = [];
  // Parsing accepts the mode so diff and migrate-config read an older file; a start refuses it.
  if (socketModeTooOpen(config.http)) problems.push(SOCKET_MODE_TOO_OPEN);
  if (socketGroupRequired(config.http)) problems.push(SOCKET_GROUP_REQUIRED);
  // Parsing accepts the slash, as for the mode; a start refuses it.
  config.http.origins.forEach((origin, at) => {
    if (origin.endsWith("/")) {
      problems.push(`http.origins[${String(at)}]: has a trailing slash, so it never matches an Origin header; write ${origin.slice(0, -1)}`);
    }
  });
  const rootProblem = await rootType(root);
  if (rootProblem !== undefined) problems.push(`root: ${rootProblem}`);
  const placement = await placementProblem(root, read, identityOf);
  if (placement !== undefined) problems.push(`configuration file: ${placement}`);
  const file = await leafOutside(rootId, config.audit.file, "audit.file", identityOf, problems);
  const keyFile = await leafOutside(rootId, config.audit.keyFile, "audit.keyFile", identityOf, problems);
  const stateDir = config.stateDir === undefined ? undefined : await outside(rootId, config.stateDir, "stateDir", identityOf, problems);
  const accepted = stateDir === undefined ? undefined : join(stateDir, ACCEPTED_FILE);
  problems.push(
    ...coinciding([
      ["the configuration file", await locationOf(read.path), `${String(read.dev)}:${String(read.ino)}`],
      ["audit.file", file, await fileIdentity(file)],
      ["audit.keyFile", keyFile, await fileIdentity(keyFile)],
      [`stateDir's ${ACCEPTED_FILE}`, accepted, await fileIdentity(accepted)],
    ]),
  );
  // The paths as configured: the realpaths above hide a link another user could plant in a folder they can write.
  if (file !== undefined) {
    await judgeConfigured(rootId, dirname(config.audit.file), dirname(file), "audit.file", "the log", folderOf, undefined, identityOf, problems);
  }
  if (keyFile !== undefined) {
    await judgeConfigured(rootId, dirname(config.audit.keyFile), dirname(keyFile), "audit.keyFile", "the key", folderOf, undefined, identityOf, problems);
  }
  if (stateDir !== undefined && config.stateDir !== undefined) {
    await judgeConfigured(rootId, config.stateDir, stateDir, "stateDir", "stateDir", folderOf, stateFolderRule(config.stateDir), identityOf, problems);
  }
  // The socket's folder is judged like the key's; the socket is then bound in the real folder judged.
  const socket = config.http.socket === undefined ? undefined : await socketPlace(rootId, config.http.socket, folderOf, identityOf, problems);
  // The group is judged where the socket will be bound; a start asks again right before the bind.
  const socketGid =
    config.http.socket === undefined || config.http.socketGroup === undefined
      ? undefined
      : await socketGidOf(config.http.socketGroup, socket, groupOf, socketHost, problems);
  if (problems.length > 0 || file === undefined || keyFile === undefined) throw new ConfigError(problems);
  // Each file is used where it was checked: a lexical join or a link retargeted later cannot move it into the root.
  const loaded: Config = {
    ...config,
    root,
    audit: { file, keyFile },
    ...(stateDir === undefined ? {} : { stateDir }),
    ...(socket === undefined ? {} : { http: { ...config.http, socket, ...(socketGid === undefined ? {} : { socketGid }) } }),
  };
  readIdentities.set(loaded, `${String(read.dev)}:${String(read.ino)}`);
  return loaded;
}

const readIdentities = new WeakMap<Config, string>();

/**
 * The device and inode of the file `loadConfig` read `config` from, taken from
 * its open descriptor, so a later comparison does not look the path up again;
 * undefined for a configuration it did not return.
 */
export function configFileIdentity(config: Config): string | undefined {
  return readIdentities.get(config);
}

/**
 * The gid of `http.socketGroup` (W93), or undefined after adding a problem
 * naming it: a name the system's group database lacks, or a socket that
 * would get another group at `place`, its path in the real folder judged
 * (undefined when that folder was refused, which is already a problem).
 */
async function socketGidOf(
  configured: string | number,
  place: string | undefined,
  groupOf: GroupLookup,
  socketHost: SocketHost | undefined,
  problems: string[],
): Promise<number | undefined> {
  let gid: number | undefined = typeof configured === "number" ? configured : undefined;
  if (typeof configured === "string") {
    try {
      gid = await groupOf(configured);
    } catch (error) {
      problems.push(error instanceof Error ? error.message : `http.socketGroup: cannot look up group ${configured}`);
      return undefined;
    }
    if (gid === undefined) {
      problems.push(`http.socketGroup: the system's group database (getent group) has no group ${configured}; name an existing group, or write its gid as a number`);
      return undefined;
    }
  }
  if (gid === undefined) return undefined;
  if (place === undefined) return undefined;
  const problem = await socketGroupProblem(place, { configured, gid }, socketHost).catch(() => `http.socket: cannot read its folder ${dirname(place)}`);
  if (problem === undefined) return gid;
  problems.push(problem);
  return undefined;
}

/** The socket's path in the real folder judged (R22), or undefined after adding a problem naming `http.socket`. */
async function socketPlace(
  root: Identity,
  socket: string,
  folderOf: FolderStat,
  identityOf: IdentityOf,
  problems: string[],
): Promise<string | undefined> {
  const before = problems.length;
  const place = await leafOutside(root, socket, "http.socket", identityOf, problems);
  if (place === undefined) return undefined;
  // A folder made after this judgment would be unjudged: another user could make or link it before the bind.
  // The walk that judges decides existence, so a folder removed between two lookups is refused too.
  const missing = `http.socket: folder ${dirname(socket)} does not exist; create it before start (tmpfiles.d, or RuntimeDirectory= in a system unit)`;
  await judgeConfigured(root, dirname(socket), dirname(place), "http.socket", "the socket", folderOf, undefined, identityOf, problems, missing);
  return problems.length === before ? place : undefined;
}

/** The kernel location of an existing file, or undefined when it cannot be resolved (another check reports that). */
export async function locationOf(path: string): Promise<string | undefined> {
  return exactRealpath(path).catch(() => undefined);
}

/** Marks the identity of a file that does not exist yet. */
const UNBORN = "unborn:";

/**
 * The device and inode of an existing file, following links. For a file that
 * does not exist yet: those of its nearest existing folder with the missing
 * names case-folded and NFC, since a volume may treat such spellings as one
 * name. Undefined when the file system cannot say.
 */
export async function fileIdentity(path: string | undefined): Promise<string | undefined> {
  if (path === undefined) return undefined;
  const missing: string[] = [];
  for (let at = path; ; at = dirname(at)) {
    try {
      const info = await stat(at, { bigint: true });
      const id = `${String(info.dev)}:${String(info.ino)}`;
      return missing.length === 0 ? id : `${UNBORN}${id}/${fold(missing.join("/"))}`;
    } catch (error) {
      if (errorCode(error) !== "ENOENT" || dirname(at) === at) return undefined;
      missing.unshift(basename(at));
    }
  }
}

/**
 * A problem for each file that shares its location, or its device and inode
 * (a hard link, another spelling on a case-insensitive volume, a bind
 * mount), with an earlier one, naming both. Checked at start only.
 */
export function coinciding(
  files: readonly (readonly [name: string, location: string | undefined, identity?: string | undefined])[],
): string[] {
  const problems: string[] = [];
  files.forEach(([name, location, identity], at) => {
    const first = files
      .slice(0, at)
      .find(([, other, otherId]) => (location !== undefined && other === location) || (identity !== undefined && otherId === identity));
    if (first === undefined) return;
    // Two spellings of a name not yet created look distinct, so the message says why they are not.
    const spelling = identity?.startsWith(UNBORN) === true && first[1] !== location;
    problems.push(`${name}: must differ from ${first[0]}${spelling ? " by more than letter case or Unicode form" : ""}`);
  });
  return problems;
}

/**
 * Adds a problem naming `field` when a folder on the configured path may
 * not be trusted (`walkTrusted`), when the location the walk judged lies in
 * the root, or when it is not `resolved`, the location `kernelPath` gave:
 * a link planted and removed between the two. Later walks open that location.
 * A folder the walk finds missing is accepted (it may be created later)
 * unless `missingProblem` is given: then it is the problem.
 */
async function judgeConfigured(
  root: Identity,
  folder: string,
  resolved: string,
  field: string,
  noun: string,
  statOf: FolderStat,
  judgeReal: ((real: string, info: Stats) => void) | undefined,
  identityOf: IdentityOf,
  problems: string[],
  missingProblem?: string,
): Promise<void> {
  try {
    const walk = await walkTrusted(folder, field, noun, statOf, () => new Error(`${field}: cannot look up its path`), judgeReal);
    if ("missing" in walk && missingProblem !== undefined) {
      problems.push(missingProblem);
      return;
    }
    if (await insideRoot(root, walk.location, identityOf)) problems.push(`${field}: must be outside root`);
    else if (walk.location !== resolved) problems.push(`${field}: changed while it was checked, or is spelled in another case or Unicode form than on disk; spell it as on disk`);
  } catch (error) {
    if (error instanceof PlacementError) problems.push(`${field}: ${error.message}`);
    else problems.push(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Why a configuration or baseline file that was read may not be used:
 * its location, symlinks resolved, lies in the root (some ancestor has the
 * root's identity), where a caller could edit it through the vault and
 * change its own access; or the path no longer names the file that was
 * read. Undefined when it may be used.
 */
export async function placementProblem(
  root: string,
  read: ConfigFile,
  identityOf: IdentityOf = statIdentity,
): Promise<string | undefined> {
  let real: string;
  let now: Identity;
  try {
    real = await exactRealpath(read.path);
    now = await stat(real, { bigint: true });
  } catch {
    return "changed while it was read";
  }
  if (now.dev !== read.dev || now.ino !== read.ino) return "changed while it was read";
  let rootId: Identity;
  try {
    rootId = await stat(root, { bigint: true });
  } catch (error) {
    return `cannot be checked: root ${unresolvable(error).message}`;
  }
  try {
    return (await insideRoot(rootId, real, identityOf)) ? "must be outside root" : undefined;
  } catch (error) {
    if (error instanceof PlacementError) return error.message;
    throw error;
  }
}

/** A location that cannot be placed; the message names the reason, not the field. */
class PlacementError extends Error {}

/**
 * Checks that `path` lies outside the root; returns its location, or
 * undefined after adding a problem naming `field`.
 */
async function outside(
  root: Identity,
  path: string,
  field: string,
  identityOf: IdentityOf,
  problems: string[],
): Promise<string | undefined> {
  try {
    const location = await kernelPath(path, identityOf);
    if (!(await insideRoot(root, location, identityOf))) return location;
    problems.push(`${field}: must be outside root`);
  } catch (error) {
    if (!(error instanceof PlacementError)) throw error;
    problems.push(`${field}: ${error.message}`);
  }
  return undefined;
}

/**
 * `outside` for a file opened without following its last component (the
 * audit log and key): its folder is checked, the leaf never followed.
 */
async function leafOutside(
  root: Identity,
  path: string,
  field: string,
  identityOf: IdentityOf,
  problems: string[],
): Promise<string | undefined> {
  const cut = path.lastIndexOf(sep);
  const leaf = path.slice(cut + 1);
  if (leaf === "" || leaf === "." || leaf === "..") {
    problems.push(`${field}: must name a file`);
    return undefined;
  }
  const folder = await outside(root, path.slice(0, cut) || sep, field, identityOf, problems);
  return folder === undefined ? undefined : join(folder, leaf);
}

/**
 * True when `location` (as `kernelPath` gives it) or any existing ancestor
 * has the root's device and inode: a differently cased spelling, a bind
 * mount of the whole root or a symlink to it all count as the root (R19, R47).
 */
async function insideRoot(root: Identity, location: string, identityOf: IdentityOf): Promise<boolean> {
  for (let at = location; ; at = dirname(at)) {
    let id: Identity | undefined;
    try {
      id = await identityOf(at);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw unresolvable(error);
    }
    if (id !== undefined && id.dev === root.dev && id.ino === root.ino) return true;
    if (dirname(at) === at) return false;
  }
}

/**
 * Where the kernel would open `path`: realpath'd whole, or, when it does
 * not exist, its nearest existing prefix realpath'd plus the missing rest.
 * No lexical normalization: `link/..` is the parent of link's target, as
 * for open. Throws a PlacementError for any other failure, a dangling
 * symlink, a missing rest holding `.`, `..` or an empty name, or an
 * existing part that opens another place than its realpath names (a procfs
 * magic link such as `/proc/<pid>/root`).
 */
async function kernelPath(path: string, identityOf: IdentityOf): Promise<string> {
  const absolute = isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`;
  try {
    return await sameIdentity(absolute, await exactRealpath(absolute), identityOf);
  } catch (error) {
    if (error instanceof PlacementError) throw error;
    if (errorCode(error) !== "ENOENT") throw unresolvable(error);
  }
  const parts = absolute.split(sep);
  for (let end = parts.length - 1; end >= 1; end--) {
    const existing = parts.slice(0, end).join(sep) || sep;
    let real: string;
    try {
      real = await sameIdentity(existing, await exactRealpath(existing), identityOf);
    } catch (error) {
      if (error instanceof PlacementError) throw error;
      if (errorCode(error) === "ENOENT") continue;
      throw unresolvable(error);
    }
    const missing = parts.slice(end);
    if (missing.every((part) => part !== "." && part !== "..") && missing.includes("")) {
      throw new PlacementError("has a trailing or doubled slash after a folder that does not exist; remove it");
    }
    if (missing.some((part) => part === "." || part === "..")) {
      throw new PlacementError("has ., .. or an empty name after a missing folder");
    }
    // realpath also reports ENOENT for a dangling symlink; only a name that is truly absent may be missing.
    const first = join(real, missing[0] ?? "");
    const present = await lstat(first).then(
      () => true,
      (error: unknown) => {
        if (errorCode(error) === "ENOENT") return false;
        throw unresolvable(error);
      },
    );
    if (present) throw new PlacementError("a symlink on its path leads nowhere");
    return join(real, ...missing);
  }
  throw new PlacementError("cannot be resolved (ENOENT)");
}

/** `real`, once `path` and `real` open the same file; the stat errors pass through. */
async function sameIdentity(path: string, real: string, identityOf: IdentityOf): Promise<string> {
  const [opened, named] = await Promise.all([identityOf(path), identityOf(real)]);
  if (opened.dev !== named.dev || opened.ino !== named.ino) {
    throw new PlacementError("opens another place than its resolved path names");
  }
  return real;
}

/**
 * `realpath` without lossy decoding: a name that is not UTF-8 would come
 * back with U+FFFD in place of its bytes, a path naming another place.
 */
async function exactRealpath(path: string): Promise<string> {
  const bytes = await realpath(path, { encoding: "buffer" });
  let text: string | undefined;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    text = undefined;
  }
  if (text === undefined || !Buffer.from(text, "utf8").equals(bytes)) throw new PlacementError("cannot be resolved (not UTF-8)");
  return text;
}

function unresolvable(error: unknown): PlacementError {
  return new PlacementError(`cannot be resolved (${errorCode(error) ?? "error"})`);
}
