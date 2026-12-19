import { open, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { parseDocument } from "yaml";
import type { AccessRules, Bounds, Config, Grant, Permission, RulesDocument } from "../contracts.js";
import { listenTarget } from "../http/listen.js";
import { loadRules } from "../policy/rules.js";
import { uploadProblem } from "../upload/types.js";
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

const absolute = (s: string): string | undefined => (isAbsolute(s) ? undefined : "must be an absolute path");

/** An exact URL path: `/` then segments of unreserved characters, none `.` or `..`, no trailing slash. */
function mcpPath(s: string): string | undefined {
  if (s.length > 256) return "must be at most 256 characters";
  return /^(?:\/[A-Za-z0-9._~-]+)+$/u.test(s) && !s.split("/").some((segment) => segment === "." || segment === "..")
    ? undefined
    : "must be a path such as /mcp: segments of letters, digits, '.', '_', '~' or '-'";
}

/** What is wrong with an `http.paths` list, checked the same at config read and at start. */
export function mcpPathsProblem(paths: readonly unknown[]): string | undefined {
  if (paths.length === 0) return "must name at least one path";
  for (let i = 0; i < paths.length; i += 1) {
    const path = paths[i];
    if (typeof path !== "string") return "must be a list of strings";
    const problem = mcpPath(path);
    if (problem !== undefined) return `${path.slice(0, 40)}: ${problem}`;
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
    out[key] = given === undefined ? fallback : r.integer(given, `bounds.${key}`, 1, Number.MAX_SAFE_INTEGER);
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

function readHttp(r: Reader, value: unknown): Config["http"] | undefined {
  const fields = r.object(value, "http", ["socket", "socketMode", "host", "port", "allowNonLoopback", "origins", "paths"]);
  if (fields === undefined) return undefined;
  const socket = fields.socket === undefined ? undefined : r.string(fields.socket, "http.socket", absolute);
  const socketMode = fields.socketMode === undefined ? 0o600 : r.integer(fields.socketMode, "http.socketMode", 0, 0o777);
  const host = fields.host === undefined ? undefined : r.string(fields.host, "http.host");
  const port = fields.port === undefined ? undefined : r.integer(fields.port, "http.port", 1, 65_535);
  const allowNonLoopback =
    fields.allowNonLoopback === undefined ? false : r.boolean(fields.allowNonLoopback, "http.allowNonLoopback");
  const origins = fields.origins === undefined ? [] : r.strings(fields.origins, "http.origins", httpsOrigin);
  const paths = fields.paths === undefined ? ["/mcp"] : r.strings(fields.paths, "http.paths", mcpPath);
  const pathsProblem = paths === undefined ? undefined : mcpPathsProblem(paths);
  if (pathsProblem !== undefined) r.problems.push(`http.paths: ${pathsProblem}`);
  if (socketMode === undefined || allowNonLoopback === undefined || origins === undefined || paths === undefined) return undefined;
  return {
    ...(socket === undefined ? {} : { socket }),
    socketMode,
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
export function validateConfig(value: unknown): Config {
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
  const http = readHttp(r, top.http);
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
  return validateConfig(value);
}

/** A configuration file's text and the identity of the file it was read from. */
export interface ConfigFile {
  readonly path: string;
  readonly text: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

/** Reads a configuration file: a regular file of bounded size, valid UTF-8, through one handle. */
export async function openConfig(path: string): Promise<ConfigFile> {
  const handle = await open(path, "r").catch(() => {
    throw new ConfigError([`${path}: cannot open`]);
  });
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size > BigInt(MAX_CONFIG_BYTES)) {
      throw new ConfigError([`${path}: must be a regular file of at most ${String(MAX_CONFIG_BYTES)} bytes`]);
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(await handle.readFile());
    return { path, text, dev: info.dev, ino: info.ino };
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError([`${path}: not readable UTF-8`]);
  } finally {
    await handle.close();
  }
}

/** The configuration file's text (`migrate`). */
export async function readConfigText(path: string): Promise<string> {
  return (await openConfig(path)).text;
}

/** `config` with the root realpath'd when it exists, so a comparison sees the root a start would serve (R64). */
export async function withResolvedRoot(config: Config): Promise<Config> {
  return { ...config, root: await realpath(config.root).catch(() => config.root) };
}

/** Reads and validates a configuration file, root realpath'd, without checking the filesystem it names (`diff`). */
export async function readConfigResolved(path: string): Promise<Config> {
  return withResolvedRoot(parseConfig(await readConfigText(path)));
}

/** Reads the configuration file at start (R47); refuses on any problem (R9). */
export async function loadConfig(path: string): Promise<Config> {
  const read = await openConfig(path);
  const config = parseConfig(read.text);
  let root: string;
  try {
    root = await realpath(config.root);
    if (!(await stat(root)).isDirectory()) throw new Error("not a folder");
  } catch {
    throw new ConfigError(["root: must be an existing folder"]);
  }
  const file = await resolveParent(config.audit.file);
  const keyFile = await resolveParent(config.audit.keyFile);
  const problems: string[] = [];
  const placement = await placementProblem(root, read);
  if (placement !== undefined) problems.push(`configuration file: ${placement}`);
  if (beneath(root, file)) problems.push("audit.file: must be outside root");
  if (beneath(root, keyFile)) problems.push("audit.keyFile: must be outside root");
  if (file === keyFile) problems.push("audit.keyFile: must differ from audit.file");
  if (config.stateDir !== undefined && beneath(root, await resolveExisting(config.stateDir))) {
    problems.push("stateDir: must be outside root");
  }
  if (problems.length > 0) throw new ConfigError(problems);
  return { ...config, root };
}

/**
 * Why a configuration or baseline file that was read may not be used:
 * its path, symlinks resolved, lies in the realpath'd `root`, where a caller
 * could edit it through the vault and change its own access; or the path no
 * longer names the file that was read. Undefined when it may be used.
 */
export async function placementProblem(root: string, read: ConfigFile): Promise<string | undefined> {
  let real: string;
  let now: { readonly dev: bigint; readonly ino: bigint };
  try {
    real = await realpath(read.path);
    now = await stat(real, { bigint: true });
  } catch {
    return "changed while it was read";
  }
  if (now.dev !== read.dev || now.ino !== read.ino) return "changed while it was read";
  return beneath(root, real) ? "must be outside root" : undefined;
}

/** `path` with its folder realpath'd when that folder exists, so a symlinked folder cannot hide the root. */
async function resolveParent(path: string): Promise<string> {
  try {
    return join(await realpath(dirname(path)), basename(path));
  } catch {
    return resolve(path);
  }
}

/** `path` with its nearest existing ancestor realpath'd, so no symlink on the way can place it inside the root. */
async function resolveExisting(path: string): Promise<string> {
  let head = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(await realpath(head), ...rest);
    } catch {
      const up = dirname(head);
      if (up === head) return resolve(path);
      rest.unshift(basename(head));
      head = up;
    }
  }
}

function beneath(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}
