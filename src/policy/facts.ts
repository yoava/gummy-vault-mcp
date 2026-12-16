import { execFile } from "node:child_process";
import type { BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { isMap, isScalar, parseDocument } from "yaml";

import type { FileFacts, Tri } from "../contracts.js";
import { errorCode } from "../resolver/fd.js";
import { fold } from "../view/fold.js";
import { parseRel } from "../view/path.js";
import { extensionOf } from "./vault.js";

/** The stat fields that must all match for cached content facts to be reused (ADR-003 cache). */
export type FileStat = Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs">;

/** Facts derived from a file's bytes. */
export type ContentFacts = Pick<FileFacts, "properties" | "tags" | "encrypted">;

/** One path to compute facts for; a file's bytes are read through `read` only on a cache miss. */
export type FactsEntry =
  | { readonly kind: "folder"; readonly rel: string }
  | {
      readonly kind: "file";
      readonly rel: string;
      /** From the same open descriptor `read` reads, never a fresh stat by path. */
      readonly stat: FileStat;
      /** The file's bytes, or undefined when they could not be read. */
      readonly read: () => Promise<Uint8Array | undefined>;
    };

export interface FactsResult {
  readonly facts: readonly FileFacts[];
  /** Why the git-crypt coverage probe failed; coverage is then unknown for every path. */
  readonly probeError: string | undefined;
}

export interface Coverage {
  /** Vault-relative path to coverage: undefined when the probe failed. */
  readonly covered: ReadonlyMap<string, Tri>;
  readonly probeError: string | undefined;
}

export interface FactStoreOptions {
  /** The vault root, absolute and realpath'd. */
  readonly root: string;
  /** Notes larger than this have unknown properties and tags. */
  readonly maxContentBytes: number;
  /** Bound on cached paths; the default matches the default `bounds.searchFiles`, so one full search pass stays cached. */
  readonly maxEntries?: number;
  /** The git executable. */
  readonly git?: string;
  /** Paths per `git check-attr` process. */
  readonly batchSize?: number;
}

const DEFAULT_MAX_ENTRIES = 50_000;
const DEFAULT_BATCH = 5_000;
const PROBE_TIMEOUT_MS = 30_000;
const MARKDOWN = new Set(["md", "markdown"]);
const GITCRYPT_HEADER = new Uint8Array([0, 0x47, 0x49, 0x54, 0x43, 0x52, 0x59, 0x50, 0x54, 0]);
const EMPTY_PROPERTIES: ReadonlyMap<string, unknown> = new Map();
const EMPTY_TAGS: ReadonlySet<string> = new Set();
const UNKNOWN: ContentFacts = { properties: "unknown", tags: "unknown", encrypted: undefined };
const run = promisify(execFile);

/** Path facts: NFC path, kind and lowercase extension; throws on a path the vault could never hold. */
export function pathFacts(rel: string, kind: "file" | "folder"): Pick<FileFacts, "path" | "kind" | "extension"> {
  const path = kind === "folder" && rel === "" ? "" : parseRel(rel);
  if (path === undefined) throw new TypeError(`not a vault path: ${JSON.stringify(rel)}`);
  const extension = kind === "file" ? extensionOf(path.slice(path.lastIndexOf("/") + 1)) : undefined;
  return { path, kind, extension };
}

/**
 * Content facts of a file's bytes (pure, synchronous: usable inside the
 * writer's callback). Non-Markdown files and notes without frontmatter have
 * known-empty properties; unreadable bytes, ciphertext, invalid UTF-8,
 * unparseable frontmatter, a duplicate or non-string top-level key, and
 * notes over `maxBytes` make properties and tags unknown (ADR-003).
 */
export function contentFacts(rel: string, bytes: Uint8Array | undefined, maxBytes: number): ContentFacts {
  const encrypted = bytes === undefined ? undefined : startsWith(bytes, GITCRYPT_HEADER);
  const extension = extensionOf(rel.slice(rel.lastIndexOf("/") + 1));
  if (extension === undefined || !MARKDOWN.has(extension)) {
    return { properties: EMPTY_PROPERTIES, tags: EMPTY_TAGS, encrypted };
  }
  if (bytes === undefined || encrypted === true || bytes.length > maxBytes) return { ...UNKNOWN, encrypted };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return { ...UNKNOWN, encrypted };
  }
  const split = splitFrontmatter(text);
  if (split === undefined) return { ...UNKNOWN, encrypted };
  const { yaml, body } = split;
  const properties = yaml === undefined ? EMPTY_PROPERTIES : parseProperties(yaml);
  if (properties === undefined) return { ...UNKNOWN, encrypted };
  const declared = declaredTags(properties);
  const inline = inlineTags(body);
  if (declared === undefined || inline === undefined) return { properties, tags: "unknown", encrypted };
  return { properties, tags: new Set([...declared, ...inline]), encrypted };
}

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
  return bytes.length >= prefix.length && prefix.every((byte, i) => bytes[i] === byte);
}

/** Frontmatter is a first line "---" up to the next line "---"; undefined when it is never closed. */
function splitFrontmatter(text: string): { readonly yaml: string | undefined; readonly body: string } | undefined {
  const open = /^---[ \t]*\r?\n/u.exec(text);
  if (open === null) return { yaml: undefined, body: text };
  const rest = text.slice(open[0].length);
  const close = /(?:^|\r?\n)---[ \t]*(?:\r?\n|$)/u.exec(rest);
  if (close === null) return undefined;
  return { yaml: rest.slice(0, close.index), body: rest.slice(close.index + close[0].length) };
}

/** Top-level frontmatter keys to typed values, or undefined when unparseable or ambiguous. */
function parseProperties(yaml: string): ReadonlyMap<string, unknown> | undefined {
  if (yaml.trim() === "") return EMPTY_PROPERTIES;
  try {
    const doc = parseDocument(yaml, { uniqueKeys: true, prettyErrors: false });
    if (doc.errors.length > 0 || doc.warnings.length > 0) return undefined;
    if (doc.contents === null) return EMPTY_PROPERTIES;
    if (!isMap(doc.contents)) return undefined;
    if (!doc.contents.items.every(({ key }) => isScalar(key) && typeof key.value === "string")) return undefined;
    const js: unknown = doc.toJS({ maxAliasCount: 100 });
    if (typeof js !== "object" || js === null) return undefined;
    return new Map(Object.entries(js));
  } catch {
    return undefined;
  }
}

/**
 * Tags from every frontmatter key that folds to `tags` or the legacy `tag`,
 * united, so no spelling of the key hides a tag from a restriction.
 */
function declaredTags(properties: ReadonlyMap<string, unknown>): string[] | undefined {
  const tags: string[] = [];
  for (const [key, value] of properties) {
    const folded = fold(key);
    if (folded !== "tags" && folded !== "tag") continue;
    const found = frontmatterTags(value);
    if (found === undefined) return undefined;
    tags.push(...found);
  }
  return tags;
}

/** Frontmatter `tags`: a string (split on commas and spaces) or a list of strings; anything else is undefined. */
function frontmatterTags(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return [];
  const items: unknown[] = Array.isArray(value) ? value : [value];
  if (!items.every((item) => typeof item === "string")) return undefined;
  return items.flatMap((item) => item.split(/[\s,]+/u)).flatMap(normalizeTag);
}

function normalizeTag(raw: string): string[] {
  const tag = fold(raw.replace(/^#+/u, ""));
  return tag === "" ? [] : [tag];
}

// CommonMark: a backtick fence's info string holds no backtick.
const FENCE = /^ {0,3}(?:(`{3,})(?![^`]*`)|(~{3,}))/u;
const INLINE_CODE = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/gu;
// The zero-width joiner and variation selector 16 sit outside the class: they only join emoji.
const INLINE_TAG = /(?<!\S)#((?:[\p{L}\p{N}\p{M}\p{Extended_Pictographic}_\-/]|\u200d|\ufe0f)+)/gu;

/**
 * Inline #tags outside fenced code and inline code; all-digit tags are not
 * tags. Undefined when a fence never closes: renderers differ on it, so the
 * tags are unknown rather than hidden.
 */
function inlineTags(body: string): string[] | undefined {
  const tags: string[] = [];
  let fence: string | undefined;
  for (const line of body.split(/\r?\n/u)) {
    const found = FENCE.exec(line);
    const marker = found === null ? undefined : (found[1] ?? found[2]);
    if (fence !== undefined) {
      if (marker?.startsWith(fence) === true && line.trim() === marker) fence = undefined;
      continue;
    }
    if (marker !== undefined) {
      fence = marker;
      continue;
    }
    for (const match of line.replace(INLINE_CODE, " ").matchAll(INLINE_TAG)) {
      const tag = match[1] ?? "";
      if (!/^\p{N}+$/u.test(tag)) tags.push(...normalizeTag(tag));
    }
  }
  return fence === undefined ? tags : undefined;
}

/** A Map in least-recently-used order, bounded to `max` entries. */
class Lru<V> {
  readonly #map = new Map<string, V>();
  constructor(private readonly max: number) {}

  get(key: string): V | undefined {
    const value = this.#map.get(key);
    if (value !== undefined) {
      this.#map.delete(key);
      this.#map.set(key, value);
    }
    return value;
  }

  set(key: string, value: V): void {
    this.#map.delete(key);
    this.#map.set(key, value);
    if (this.#map.size > this.max) {
      const oldest = this.#map.keys().next();
      if (oldest.done !== true) this.#map.delete(oldest.value);
    }
  }

  clear(): void {
    this.#map.clear();
  }

  get size(): number {
    return this.#map.size;
  }
}

interface Repo {
  /** Absolute folders from the work tree top down to the root's parent, whose .gitattributes apply too. */
  readonly above: readonly string[];
  readonly infoAttributes: string;
}

interface CachedContent {
  readonly stat: FileStat;
  readonly facts: ContentFacts;
}

function sameStat(a: FileStat, b: FileStat): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** Stat key of a path that may be absent; never follows a symlink. */
async function statKey(path: string): Promise<string> {
  try {
    const s = await lstat(path, { bigint: true });
    return `${String(s.dev)}:${String(s.ino)}:${String(s.size)}:${String(s.mtimeNs)}:${String(s.ctimeNs)}`;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return "absent";
    throw error;
  }
}

/** Vault-relative folders whose .gitattributes apply to `rel`: the root and every folder above it. */
function ancestors(rel: string): string[] {
  if (rel === "") return [];
  const segments = rel.split("/");
  return segments.slice(0, -1).map((_, i) => segments.slice(0, i + 1).join("/")).concat("");
}

/**
 * Computes and caches one vault's file facts (ADR-003, R62). Content facts
 * are cached per path and reused only while device, inode, size, mtime and
 * ctime (ns) all match. git-crypt coverage comes from one batched `git
 * check-attr` per batch, with system and global git config disabled; it is
 * cached per path and dropped whenever a `.gitattributes` above a probed
 * path or the repository's info/attributes changes. Both caches are LRU
 * bounded. Facts survive a rules reload; decisions are not cached here.
 */
export class FactStore {
  readonly #root: string;
  readonly #maxContentBytes: number;
  readonly #git: string;
  readonly #batchSize: number;
  readonly #maxEntries: number;
  readonly #content: Lru<CachedContent>;
  readonly #coverage: Lru<boolean>;
  /** Bumped whenever cached coverage is dropped, so an answer from before the drop is not cached. */
  #generation = 0;
  /** Absolute attribute file to the stat key it had when coverage was last probed. */
  readonly #attributeKeys = new Map<string, string>();
  #repo: Promise<Repo | "none"> | undefined;

  constructor(options: FactStoreOptions) {
    this.#root = options.root;
    this.#maxContentBytes = options.maxContentBytes;
    this.#git = options.git ?? "git";
    this.#batchSize = options.batchSize ?? DEFAULT_BATCH;
    this.#maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.#content = new Lru(this.#maxEntries);
    this.#coverage = new Lru(this.#maxEntries);
  }

  /** Cached paths, for tests and diagnostics. */
  get size(): { readonly content: number; readonly coverage: number } {
    return { content: this.#content.size, coverage: this.#coverage.size };
  }

  /** Facts for each entry, in order; coverage for all of them comes from one probe per batch. */
  async facts(entries: readonly FactsEntry[]): Promise<FactsResult> {
    const paths = entries.map((entry) => pathFacts(entry.rel, entry.kind));
    const contents: ContentFacts[] = [];
    for (const [i, entry] of entries.entries()) {
      const path = paths[i]?.path ?? "";
      contents.push(
        entry.kind === "folder"
          ? { properties: EMPTY_PROPERTIES, tags: EMPTY_TAGS, encrypted: false }
          : await this.#contentOf(path, entry),
      );
    }
    const { covered, probeError } = await this.coverage(paths.map(({ path }) => path));
    const facts = paths.map((path, i): FileFacts => {
      const content = contents[i] ?? UNKNOWN;
      return { ...path, ...content, gitCryptCovered: covered.get(path.path) };
    });
    return { facts, probeError };
  }

  async #contentOf(path: string, entry: Extract<FactsEntry, { kind: "file" }>): Promise<ContentFacts> {
    const cached = this.#content.get(path);
    if (cached !== undefined && sameStat(cached.stat, entry.stat)) return cached.facts;
    const bytes = await entry.read();
    const facts = contentFacts(path, bytes, this.#maxContentBytes);
    if (bytes !== undefined) this.#content.set(path, { stat: entry.stat, facts });
    return facts;
  }

  /**
   * Whether a filter=git-crypt or filter=git-crypt-<key> attribute covers
   * each vault-relative path: false for every path when the vault is not in
   * a git work tree, undefined with `probeError` when the probe fails.
   */
  async coverage(rels: readonly string[]): Promise<Coverage> {
    for (const rel of rels) {
      if (rel !== "" && parseRel(rel) !== rel) throw new TypeError(`not a vault path: ${JSON.stringify(rel)}`);
    }
    try {
      const repo = await this.#discover();
      if (repo === "none") return { covered: new Map(rels.map((rel) => [rel, false])), probeError: undefined };
      await this.#revalidate(repo, rels);
      const generation = this.#generation;
      const missing = [...new Set(rels.filter((rel) => this.#coverage.get(rel) === undefined))];
      const fresh = new Map<string, boolean>();
      for (let i = 0; i < missing.length; i += this.#batchSize) {
        const answers = await this.#checkAttr(missing.slice(i, i + this.#batchSize));
        // Attribute files changed while git ran: these answers may predate the change.
        if (generation !== this.#generation) throw new Error("attribute files changed during the coverage probe");
        for (const [rel, covered] of answers) {
          fresh.set(rel, covered);
          this.#coverage.set(rel, covered);
        }
      }
      return {
        covered: new Map(rels.map((rel) => [rel, fresh.get(rel) ?? this.#coverage.get(rel)])),
        probeError: undefined,
      };
    } catch (error) {
      this.#repo = undefined;
      const probeError = error instanceof Error ? error.message.split("\n")[0] : "probe failed";
      return { covered: new Map(rels.map((rel) => [rel, undefined])), probeError };
    }
  }

  /** Runs the coverage probe once without the cache: the start check (ADR-003: a failed probe refuses start). */
  async probe(): Promise<string | undefined> {
    this.#repo = undefined;
    try {
      const repo = await this.#discover();
      if (repo !== "none") await this.#checkAttr([""]);
      return undefined;
    } catch (error) {
      this.#repo = undefined;
      return error instanceof Error ? error.message.split("\n")[0] : "probe failed";
    }
  }

  #discover(): Promise<Repo | "none"> {
    this.#repo ??= this.#findRepo();
    return this.#repo;
  }

  async #findRepo(): Promise<Repo | "none"> {
    let stdout: string;
    try {
      ({ stdout } = await this.#runGit(
        ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"],
        "",
      ));
    } catch (error) {
      const stderr = typeof error === "object" && error !== null && "stderr" in error ? String(error.stderr) : "";
      // Only git's plain no-repository answer means none; a broken gitlink or a
      // filesystem boundary leaves coverage unknown.
      if (/^fatal: not a git repository \(or any of the parent directories\): \.git$/mu.test(stderr)) return "none";
      throw error;
    }
    const [commonDir, top] = stdout.split("\n");
    if (commonDir === undefined || top === undefined || commonDir === "" || top === "") {
      throw new Error("git rev-parse gave no repository paths");
    }
    const above: string[] = [];
    for (let dir = this.#root; dir !== top && dir !== dirname(dir); ) {
      dir = dirname(dir);
      above.unshift(dir);
    }
    return { above, infoAttributes: join(commonDir, "info", "attributes") };
  }

  /** Drops all cached coverage when an attribute file that applies to `rels` changed since it was last seen. */
  async #revalidate(repo: Repo, rels: readonly string[]): Promise<void> {
    const files = new Set([repo.infoAttributes, ...repo.above.map((dir) => join(dir, ".gitattributes"))]);
    for (const rel of rels) {
      for (const folder of ancestors(rel)) files.add(join(this.#root, folder, ".gitattributes"));
    }
    let changed = false;
    const keys = new Map<string, string>();
    for (const file of files) {
      const key = await statKey(file);
      keys.set(file, key);
      const seen = this.#attributeKeys.get(file);
      if (seen !== undefined && seen !== key) changed = true;
    }
    // A cached path's attribute files were all recorded before it was probed, so an unseen file affects none.
    if (changed || this.#attributeKeys.size + keys.size > this.#maxEntries) {
      this.#coverage.clear();
      this.#attributeKeys.clear();
      this.#generation += 1;
    }
    for (const [file, key] of keys) this.#attributeKeys.set(file, key);
  }

  async #checkAttr(rels: readonly string[]): Promise<Map<string, boolean>> {
    const asked = rels.map((rel) => (rel === "" ? "." : rel));
    const input = `${asked.join("\0")}\0`;
    const { stdout } = await this.#runGit(["check-attr", "-z", "--stdin", "filter"], input);
    const fields = stdout.split("\0");
    const answers = new Map<string, string>();
    for (let i = 0; i + 2 < fields.length; i += 3) {
      const [path, attribute, value] = [fields[i], fields[i + 1], fields[i + 2]];
      if (path === undefined || attribute !== "filter" || value === undefined) throw new Error("git check-attr output malformed");
      answers.set(path, value);
    }
    const out = new Map<string, boolean>();
    for (const [i, rel] of rels.entries()) {
      const value = answers.get(asked[i] ?? "");
      if (value === undefined) throw new Error("git check-attr skipped a path");
      out.set(rel, value === "git-crypt" || value.startsWith("git-crypt-"));
    }
    return out;
  }

  /** Runs git in the root without a shell, with system and global config and inherited git variables off. */
  async #runGit(args: readonly string[], input: string): Promise<{ stdout: string }> {
    const pending = run(this.#git, args, {
      cwd: this.#root,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        LC_ALL: "C",
      },
      encoding: "utf8",
      maxBuffer: Buffer.byteLength(input) * 4 + 64 * 1024 * 1024,
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    pending.child.stdin?.on("error", () => undefined);
    pending.child.stdin?.end(input);
    return await pending;
  }
}
