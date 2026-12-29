import { execFile } from "node:child_process";
import type { BigIntStats, Dirent } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { type Document, isMap, isScalar, parseDocument, visit } from "yaml";

import type { FileFacts, Tri } from "../contracts.js";
import { closeQuietly, errorCode, segmentsOf, validSegment } from "../resolver/fd.js";
import { fileFlags } from "../fs/flags.js";
import { Pace } from "../view/deadline.js";
import { fold, looseFold } from "../view/fold.js";
import { isDotName, parsePath, parseRel } from "../view/path.js";
import { cutTag, INLINE_TAG, inlineForms, MAX_SEEN_TAG, normalizeTag, SEEN_TAG, seenForm, seenForms } from "./tags.js";
import { extensionOf } from "./vault.js";

/** The stat fields that must all match for cached content facts to be reused (ADR-003 cache). */
export type FileStat = Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs">;

/** Facts derived from a file's bytes. */
export type ContentFacts = Pick<FileFacts, "properties" | "tags" | "seenTags" | "encrypted">;

/** One path to compute facts for; a file's bytes are read through `read` only on a cache miss. */
export type FactsEntry =
  | { readonly kind: "folder"; readonly rel: string }
  | {
      readonly kind: "file";
      readonly rel: string;
      /** From the same open descriptor `read` reads, never a fresh stat by path. */
      readonly stat: FileStat;
      /** Whether the file's configured media type is text/markdown; only Markdown has properties and tags. */
      readonly markdown: boolean;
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

/**
 * What git-crypt means for content at a path, as a write must know it:
 * "none" when no git-crypt filter covers the path, so a commit stores it
 * in clear text; "required" when one covers it and the filter's `required`
 * setting is true, so git refuses to commit it when the filter fails;
 * "unrequired" when one covers it without that setting, so a failed filter
 * commits it in clear text; "unreadable" when one covers it and git could
 * not read the setting; "unknown" when coverage is.
 */
export type WriteRisk = "none" | "required" | "unrequired" | "unreadable" | "unknown";

export interface FactStoreOptions {
  /** The vault root, absolute and realpath'd. */
  readonly root: string;
  /** Notes larger than this have unknown properties and tags. */
  readonly maxContentBytes: number;
  /** Bound on cached paths; the default matches the default `bounds.searchFiles`, so one full search pass stays cached. */
  readonly maxEntries?: number;
  /** Bound on the cached content facts: the summed size of their files plus an estimate of the facts themselves. */
  readonly maxCachedBytes?: number;
  /** The git executable. */
  readonly git?: string;
  /** Paths per `git check-attr` process. */
  readonly batchSize?: number;
  /** Wall-clock time in nanoseconds since the epoch, as file timestamps count it. */
  readonly now?: () => bigint;
}

const DEFAULT_MAX_ENTRIES = 50_000;
const DEFAULT_MAX_CACHED_BYTES = 256 * 1024 * 1024;
/** A .gitattributes larger than this is not read: without a repository it counts as mentioning git-crypt. */
const MAX_ATTRIBUTES_BYTES = 1024 * 1024;
const DEFAULT_BATCH = 5_000;
const PROBE_TIMEOUT_MS = 30_000;
/** Coarsest common timestamp granularity (FAT): a file changed this recently may change again with the same stat. */
const RACY_NS = 2_000_000_000n;
const GITCRYPT_HEADER = new Uint8Array([0, 0x47, 0x49, 0x54, 0x43, 0x52, 0x59, 0x50, 0x54, 0]);
const EMPTY_PROPERTIES: ReadonlyMap<string, unknown> = new Map();

/**
 * Frontmatter longer than this, in UTF-8 bytes, is not parsed: its
 * properties and tags are unknown. YAML parsing with unique keys grows
 * faster than linearly and runs synchronously: at 64 KiB one note stalled
 * every request for up to a second, at this bound the worst measured shape
 * (thousands of keys, anchors or aliases) parses in tens of milliseconds.
 */
export const MAX_FRONTMATTER_BYTES = 8 * 1024;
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
 * writer's callback). `markdown` is the caller's answer to whether the
 * file's configured media type is text/markdown. Non-Markdown files and
 * notes without frontmatter have known-empty properties; unreadable bytes,
 * ciphertext, invalid UTF-8, unparseable frontmatter, frontmatter with a line
 * end only some readers know, a duplicate or non-string top-level key, a YAML merge key (`<<`) anywhere, frontmatter
 * over MAX_FRONTMATTER_BYTES, and notes over `maxBytes` make properties and
 * tags unknown (ADR-003); an inline tag of millions of characters makes
 * the tags unknown, as does a key that only looks like "tags".
 */
export function contentFacts(bytes: Uint8Array | undefined, markdown: boolean, maxBytes: number): ContentFacts {
  const encrypted = bytes === undefined ? undefined : startsWith(bytes, GITCRYPT_HEADER);
  if (!markdown) return { properties: EMPTY_PROPERTIES, tags: EMPTY_TAGS, encrypted };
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
  if (yaml !== undefined && Buffer.byteLength(yaml, "utf8") > MAX_FRONTMATTER_BYTES) return { ...UNKNOWN, encrypted };
  const properties = yaml === undefined ? EMPTY_PROPERTIES : parseProperties(yaml);
  if (properties === undefined) return { ...UNKNOWN, encrypted };
  const declared = declaredTags(properties);
  const inline = inlineTags(body);
  if (declared === undefined || inline === undefined) return { properties, tags: "unknown", encrypted };
  const seen = [...declared.seen, ...inline.seen];
  return { properties, tags: new Set([...declared.tags, ...inline.tags]), ...(seen.length === 0 ? {} : { seenTags: new Set(seen) }), encrypted };
}

/** True when the bytes start with the git-crypt header: ciphertext on disk. */
export function hasGitCryptHeader(bytes: Uint8Array): boolean {
  return startsWith(bytes, GITCRYPT_HEADER);
}

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
  return bytes.length >= prefix.length && prefix.every((byte, i) => bytes[i] === byte);
}

/**
 * Frontmatter is a first line "---" up to the next line "---"; undefined when
 * it is never closed, or holds a line end only some readers know: a carriage
 * return alone, a vertical tab, a form feed, or a Unicode NEL, LS or PS.
 */
const ODD_LINE_END = String.raw`(?:\r(?!\n)|[\v\f\u0085\u2028\u2029])`;
const ODD_OPENING = new RegExp(String.raw`^---[ \t]*${ODD_LINE_END}`, "u");
const HAS_ODD_LINE_END = new RegExp(ODD_LINE_END, "u");

function splitFrontmatter(text: string): { readonly yaml: string | undefined; readonly body: string } | undefined {
  if (ODD_OPENING.test(text)) return undefined;
  const open = /^---[ \t]*\r?\n/u.exec(text);
  if (open === null) return { yaml: undefined, body: text };
  const rest = text.slice(open[0].length);
  const close = /(?:^|\r?\n)---[ \t]*(?:\r?\n|$)/u.exec(rest);
  if (close === null || HAS_ODD_LINE_END.test(rest.slice(0, close.index + close[0].length))) return undefined;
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
    // YAML 1.2 keeps `<<` as a plain key, but YAML 1.1 readers such as Obsidian's merge it: the facts would differ.
    if (hasAmbiguousKey(doc)) return undefined;
    const js: unknown = doc.toJS({ maxAliasCount: 100 });
    if (typeof js !== "object" || js === null) return undefined;
    return new Map(Object.entries(js));
  } catch {
    return undefined;
  }
}

/**
 * True when any mapping key at any depth is a plain `<<` (a merge in YAML 1.1),
 * an alias (which may resolve to `<<`), or not a scalar.
 */
function hasAmbiguousKey(doc: Document): boolean {
  let found = false;
  visit(doc, {
    Pair(_, pair) {
      if (isScalar(pair.key) && (pair.key.value !== "<<" || pair.key.type !== "PLAIN")) return undefined;
      found = true;
      return visit.BREAK;
    },
  });
  return found;
}

/** The tags of a text, and the other forms in which a reader may see them (`FileFacts.seenTags`). */
interface FoundTags {
  readonly tags: string[];
  readonly seen: string[];
}

/**
 * Tags from every frontmatter key that folds to `tags` or the legacy `tag`,
 * united, so no spelling of the key hides a tag from a restriction.
 * Undefined, so every tag rule matches, when a key only looks like one of them.
 */
function declaredTags(properties: ReadonlyMap<string, unknown>): FoundTags | undefined {
  const tags: string[] = [];
  const seen: string[] = [];
  for (const [key, value] of properties) {
    const folded = fold(key);
    if (folded !== "tags" && folded !== "tag") {
      if (["tags", "tag"].includes(looseFold(key))) return undefined;
      continue;
    }
    const found = frontmatterTags(value);
    if (found === undefined) return undefined;
    tags.push(...found.tags);
    seen.push(...found.seen);
  }
  return { tags, seen };
}

/** Frontmatter `tags`: a string (split on commas and spaces) or a list of strings; anything else is undefined. */
function frontmatterTags(value: unknown): FoundTags | undefined {
  if (value === undefined || value === null) return { tags: [], seen: [] };
  const items: unknown[] = Array.isArray(value) ? value : [value];
  if (!items.every((item) => typeof item === "string")) return undefined;
  // \s holds the invisible U+FEFF: a reader sees no end there, so what it cuts is only a part of a tag.
  const words = items.flatMap((item) => item.split(/(?:(?!\uFEFF)\s|,)+/u));
  const tags: string[] = [];
  const seen = words.flatMap(seenForms);
  for (const word of words) {
    const [first = "", ...rest] = word.replace(/^\uFEFF+/u, "").split("\uFEFF");
    const cut = cutTag(first, rest.join(""));
    tags.push(...cut.tags);
    seen.push(...cut.seen, ...rest.flatMap(normalizeTag));
  }
  return { tags, seen };
}

/** Most seen forms worked out for one note, far more than a note people write needs; each costs time. */
const MAX_SEEN_FORMS = 100_000;

/**
 * Inline #tags anywhere in the body, code included, so no rendering choice
 * hides one; all-digit tags are not tags. Undefined when the seen forms are
 * too many or would take more memory than the note, and when one tag is too
 * long to match: the engine throws a RangeError after about four million
 * characters, which would fail every request that reads the note.
 */
function inlineTags(body: string): FoundTags | undefined {
  const tags: string[] = [];
  const seen: string[] = [];
  try {
    // Where a tag ends for a reader; one the facts cut shorter is only a part of it.
    const ends = new Map<number, number>();
    let room = body.length + 18 * MAX_SEEN_TAG;
    const keep = (forms: readonly string[]): boolean => {
      seen.push(...forms);
      for (const form of forms) room -= form.length;
      return room >= 0 && seen.length <= MAX_SEEN_FORMS;
    };
    if (/[^\t\n\r\x20-\x7e]/u.test(body)) {
      for (const { 0: { length }, 1: raw = "", index } of body.matchAll(SEEN_TAG)) {
        ends.set(index, index + length);
        const forms = inlineForms(raw);
        if (forms === undefined || !keep(forms)) return undefined;
      }
    }
    for (const { 0: { length }, 1: tag = "", index } of body.matchAll(INLINE_TAG)) {
      const end = ends.get(index);
      ends.delete(index);
      if (/^\p{N}+$/u.test(tag)) continue;
      const cut = cutTag(tag, end === undefined ? "" : body.slice(index + length, end));
      tags.push(...cut.tags);
      seen.push(...cut.seen);
    }
    // Left are the tags behind an invisible letter, which are none to the facts.
    for (const [start, end] of ends) if (!keep([seenForm(body.slice(start + 1, end))])) return undefined;
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
  return { tags, seen };
}

/** A Map in least-recently-used order, bounded to `max` entries and to `maxWeight` summed over `weigh`. */
class Lru<V> {
  readonly #map = new Map<string, V>();
  #weight = 0;
  constructor(
    private readonly max: number,
    private readonly weigh: (value: V) => number = () => 0,
    private readonly maxWeight = Infinity,
  ) {}

  get(key: string): V | undefined {
    const value = this.#map.get(key);
    if (value !== undefined) {
      this.#map.delete(key);
      this.#map.set(key, value);
    }
    return value;
  }

  set(key: string, value: V): void {
    this.#delete(key);
    if (this.weigh(value) > this.maxWeight) return;
    this.#map.set(key, value);
    this.#weight += this.weigh(value);
    while (this.#map.size > this.max || this.#weight > this.maxWeight) {
      const oldest = this.#map.keys().next();
      if (oldest.done === true) break;
      this.#delete(oldest.value);
    }
  }

  #delete(key: string): void {
    const value = this.#map.get(key);
    if (value === undefined) return;
    this.#map.delete(key);
    this.#weight -= this.weigh(value);
  }

  clear(): void {
    this.#map.clear();
    this.#weight = 0;
  }

  get size(): number {
    return this.#map.size;
  }
}

interface Repo {
  readonly kind: "repo";
  /** Absolute folders from the work tree top down to the root's parent, whose .gitattributes apply too. */
  readonly above: readonly string[];
  /** Other files check-attr reads: info/attributes, the config, the index, a configured core.attributesFile. */
  readonly inputs: readonly string[];
  readonly config: string;
  /** Stat key the config had when core.attributesFile was read; undefined when it was racy. */
  readonly configKey: string | undefined;
}

interface NoRepo {
  readonly kind: "none";
  /** A vault-relative .gitattributes that mentions git-crypt, which a copy without its repository may still mean. */
  readonly crypt: string | undefined;
  /**
   * Stat keys, taken before discovery, of `.git` in the root and every
   * folder above it and of every .gitattributes the mention walk read: a
   * change to any of them, or to an unseen .gitattributes above a probed
   * path, means discovery must run again.
   */
  readonly keys: ReadonlyMap<string, string>;
  /** A key was too fresh to detect a same-stat change, so discovery runs again on the next probe. */
  readonly racy: boolean;
}

interface CachedContent {
  readonly stat: FileStat;
  readonly markdown: boolean;
  readonly facts: ContentFacts;
  /** The bytes it may hold in memory: the note's text, which its strings may be slices of, and its facts. */
  readonly bytes: number;
}

/** Estimated bytes of one value in memory; an empty list, map or string measured 40 to 57. */
const VALUE_BYTES = 64;

/** Estimated bytes the facts take beside the note's text: every value, map key and tag, a value shared through an alias once. */
function factsBytes({ properties, tags, seenTags }: ContentFacts): number {
  let values = (tags === "unknown" ? 0 : tags.size) + (seenTags?.size ?? 0);
  const pending: unknown[] = properties === "unknown" ? [] : [...properties.values()];
  if (properties !== "unknown") values += properties.size;
  const seen = new Set<object>();
  while (pending.length > 0) {
    const value = pending.pop();
    values += 1;
    if (typeof value !== "object" || value === null || seen.has(value)) continue;
    seen.add(value);
    const children = Object.values(value);
    // A map's keys; counting a list's too keeps the estimate on the high side.
    values += children.length;
    for (const child of children) pending.push(child);
  }
  // A seen form is a string of its own, up to 18 times as long as its tag, not a slice of the note.
  let own = 0;
  for (const tag of seenTags ?? []) own += 2 * tag.length;
  return values * VALUE_BYTES + own;
}

function sameStat(a: FileStat, b: FileStat): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** True when the file changed so recently that a same-size rewrite could leave its stat unchanged (git's racy-clean rule). */
function isRacy(stat: Pick<FileStat, "mtimeNs" | "ctimeNs">, now: bigint): boolean {
  return stat.mtimeNs > now - RACY_NS || stat.ctimeNs > now - RACY_NS;
}

/** Stat key of a path that may be absent, and whether it is racy; never follows a symlink. */
async function statKey(path: string, now: bigint): Promise<{ readonly key: string; readonly racy: boolean }> {
  try {
    const s = await lstat(path, { bigint: true });
    return {
      key: `${String(s.dev)}:${String(s.ino)}:${String(s.size)}:${String(s.mtimeNs)}:${String(s.ctimeNs)}`,
      racy: isRacy(s, now),
    };
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return { key: "absent", racy: false };
    throw error;
  }
}

/** Vault-relative folders whose .gitattributes apply to `rel`: the root and every folder above it. */
function ancestors(rel: string): string[] {
  if (rel === "") return [];
  const segments = rel.split("/");
  return segments.slice(0, -1).map((_, i) => segments.slice(0, i + 1).join("/")).concat("");
}

/** The stat key of a `.gitattributes` too long to stat by name that its folder lists: never a real key, so never "absent". */
const UNREADABLE = "unreadable";

/**
 * The key `gitCryptMention` records for a `.gitattributes` too long to stat
 * by name: UNREADABLE when its folder lists it as a file, else "absent"
 * (folder missing or itself too long). Read from the folder's listing, so a
 * path asked for in that window costs no rediscovery.
 */
async function longAttributesKey(file: string): Promise<string> {
  try {
    const listed = await readdir(dirname(file), { withFileTypes: true });
    return listed.some((child) => child.name === ".gitattributes" && child.isFile()) ? UNREADABLE : "absent";
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ENAMETOOLONG") return "absent";
    throw error;
  }
}

/**
 * The first .gitattributes under `root` that mentions git-crypt, walking as
 * the resolver does: dot folders, refused names and paths `parseRel` refuses
 * skipped, symlinks never followed. A folder whose absolute path is too
 * long to open by name (ENAMETOOLONG) is skipped: the resolver serves
 * nothing beneath it and no write reaches it (TASK-026). A `.gitattributes`
 * listed in a folder that opens but too long to read by name is a mention,
 * as a note beside it may still be served (TASK-031). Each file's stat key
 * goes into `keys` before it is read, and its racy state into `racy`.
 */
async function gitCryptMention(root: string, keys: Map<string, string>, now: bigint, racy: { value: boolean }): Promise<string | undefined> {
  const pending = [""];
  for (let rel = pending.pop(); rel !== undefined; rel = pending.pop()) {
    let children: Dirent[];
    try {
      children = await readdir(rel === "" ? root : join(root, rel), { withFileTypes: true });
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR" || code === "ENAMETOOLONG") continue;
      throw error;
    }
    for (const child of children) {
      const path = rel === "" ? child.name : `${rel}/${child.name}`;
      if (child.name === ".gitattributes" && child.isFile()) {
        let mentions: boolean;
        try {
          const key = await statKey(join(root, path), now);
          keys.set(join(root, path), key.key);
          if (key.racy) racy.value = true;
          mentions = await mentionsGitCrypt(join(root, path));
        } catch (error) {
          if (errorCode(error) !== "ENAMETOOLONG") throw error;
          keys.set(join(root, path), UNREADABLE);
          return path;
        }
        if (mentions) return path;
      } else if (child.isDirectory() && !isDotName(child.name) && validSegment(child.name) && parseRel(path) === path) {
        // A folder the resolver refuses (TASK-006 AC-2) holds nothing it serves, so its attributes are never read.
        pending.push(path);
      }
    }
  }
  return undefined;
}

/** Facts of bytes that are not the whole file: a short read or a size change since fstat. */
function partialFacts(bytes: Uint8Array, markdown: boolean): ContentFacts {
  const encrypted = bytes.length >= GITCRYPT_HEADER.length ? startsWith(bytes, GITCRYPT_HEADER) : undefined;
  return markdown ? { ...UNKNOWN, encrypted } : { properties: EMPTY_PROPERTIES, tags: EMPTY_TAGS, encrypted };
}

/** Coverage from a path's git-crypt filter as `#filters` gives it. */
function covers(filter: string | undefined): Tri {
  return filter === undefined ? undefined : filter !== "";
}

function noRepoError(repo: NoRepo): string | undefined {
  return repo.crypt === undefined
    ? undefined
    : `no git repository found, but ${repo.crypt} mentions git-crypt: coverage is unknown`;
}

/** True when the file names git-crypt, or is too large to read whole: unknown counts as a mention. */
async function mentionsGitCrypt(path: string): Promise<boolean> {
  const handle = await open(path, fileFlags());
  try {
    const buffer = Buffer.alloc(MAX_ATTRIBUTES_BYTES + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > MAX_ATTRIBUTES_BYTES) return true;
    }
    return buffer.subarray(0, length).toString("utf8").includes("git-crypt");
  } finally {
    await closeQuietly(handle);
  }
}

/**
 * Computes and caches one vault's file facts (ADR-003, R62). Content facts
 * are cached per path and reused only while device, inode, size, mtime and
 * ctime (ns) all match; a file changed within the last 2 s, or read short,
 * is not cached. git-crypt coverage comes from one batched `git check-attr`
 * per batch, with system and global git config disabled; it is cached per
 * path and dropped whenever an input check-attr reads changes: a
 * `.gitattributes` above a probed path, info/attributes, the config, the
 * index, or a configured core.attributesFile. Both caches are LRU bounded,
 * content facts also by the size of their files and facts. "No repository" is
 * rechecked on each probe against `.git` and the .gitattributes it saw;
 * with no `.git` entry from the root up it is decided without running git.
 * Whether git ignores a path (TASK-022) is asked on each call.
 * A covering filter's `required` setting (TASK-020) is never cached: it is
 * read once per `writeRisk` call, since an included or per-worktree config
 * file can change it without the main config changing.
 * Facts survive a rules reload; decisions are not cached here.
 */
export class FactStore {
  readonly #root: string;
  readonly #maxContentBytes: number;
  readonly #git: string;
  readonly #batchSize: number;
  readonly #maxEntries: number;
  readonly #now: () => bigint;
  readonly #content: Lru<CachedContent>;
  /** The git-crypt filter covering each path, "" for none. */
  readonly #coverage: Lru<string>;
  /** Bumped whenever cached coverage is dropped, so an answer from before the drop is not cached. */
  #generation = 0;
  /** Absolute attribute file to the stat key it had when coverage was last probed. */
  readonly #attributeKeys = new Map<string, string>();
  #repo: Promise<Repo | NoRepo> | undefined;

  constructor(options: FactStoreOptions) {
    this.#root = options.root;
    this.#maxContentBytes = options.maxContentBytes;
    this.#git = options.git ?? "git";
    this.#batchSize = options.batchSize ?? DEFAULT_BATCH;
    this.#maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.#now = options.now ?? (() => BigInt(Date.now()) * 1_000_000n);
    this.#content = new Lru(
      this.#maxEntries,
      (cached) => cached.bytes,
      options.maxCachedBytes ?? DEFAULT_MAX_CACHED_BYTES,
    );
    this.#coverage = new Lru(this.#maxEntries);
  }

  /** Cached paths and tracked attribute files, for tests and diagnostics. */
  get size(): { readonly content: number; readonly coverage: number; readonly attributes: number } {
    return { content: this.#content.size, coverage: this.#coverage.size, attributes: this.#attributeKeys.size };
  }

  /**
   * Facts for each entry, in order; coverage comes from `known`, gathered
   * earlier in the same request, and for any path it lacks from one probe
   * per batch.
   */
  async facts(entries: readonly FactsEntry[], known?: ReadonlyMap<string, Tri>): Promise<FactsResult> {
    const paths = entries.map((entry) => pathFacts(entry.rel, entry.kind));
    const contents: ContentFacts[] = [];
    const pace = new Pace();
    for (const [i, entry] of entries.entries()) {
      if (pace.due) await pace.turn();
      const path = paths[i]?.path ?? "";
      contents.push(
        entry.kind === "folder"
          ? { properties: EMPTY_PROPERTIES, tags: EMPTY_TAGS, encrypted: false }
          : await this.#contentOf(path, entry),
      );
    }
    const unknown = paths.map(({ path }) => path).filter((path) => known?.has(path) !== true);
    const { covered, probeError } =
      unknown.length === 0 ? { covered: new Map<string, Tri>(), probeError: undefined } : await this.coverage(unknown);
    const facts = paths.map((path, i): FileFacts => {
      const content = contents[i] ?? UNKNOWN;
      const gitCryptCovered = known?.has(path.path) === true ? known.get(path.path) : covered.get(path.path);
      return { ...path, ...content, gitCryptCovered };
    });
    return { facts, probeError };
  }

  async #contentOf(path: string, entry: Extract<FactsEntry, { kind: "file" }>): Promise<ContentFacts> {
    const cached = this.#content.get(path);
    if (cached !== undefined && cached.markdown === entry.markdown && sameStat(cached.stat, entry.stat)) {
      return cached.facts;
    }
    const bytes = await entry.read();
    const now = this.#now();
    if (bytes !== undefined && BigInt(bytes.length) !== entry.stat.size) return partialFacts(bytes, entry.markdown);
    const facts = contentFacts(bytes, entry.markdown, this.#maxContentBytes);
    if (bytes !== undefined && !isRacy(entry.stat, now)) {
      this.#content.set(path, { stat: entry.stat, markdown: entry.markdown, facts, bytes: bytes.length + factsBytes(facts) });
    }
    return facts;
  }

  /**
   * Whether a filter=git-crypt or filter=git-crypt-<key> attribute covers
   * each vault-relative path: false for every path when the vault is not in
   * a git work tree and no .gitattributes under the root mentions
   * git-crypt; undefined with `probeError` when it does or the probe fails.
   * Throws for a path `parsePath` or a segment rule (`segmentsOf`) refuses,
   * so no caller probes git with a spelling the resolver never serves; any
   * depth passes, for a delete's `.trash/` path.
   */
  async coverage(rels: readonly string[]): Promise<Coverage> {
    const { filters, probeError } = await this.#filters(rels);
    return { covered: new Map(rels.map((rel) => [rel, covers(filters.get(rel))])), probeError };
  }

  /**
   * The risk of writing content at each vault-relative path (TASK-020):
   * coverage as `coverage` gives it, and for a covered path whether the
   * repository's config, system and global config off, gives its filter's
   * `required` setting as a git boolean true, read now, once per filter.
   * Unset, false or a value git does not read as a boolean is "unrequired";
   * a git error reading it is "unreadable". Coverage is probed now too, never taken from the
   * cache, whose keys miss a `core.attributesFile` set through an included
   * or per-worktree config. A path inside a repository nested under the
   * root (a `.git` entry in a folder between the root and the path) is
   * "unknown": that repository, not the one git answers for from the
   * root, would commit it. Throws as `coverage` does.
   */
  async writeRisk(rels: readonly string[]): Promise<ReadonlyMap<string, WriteRisk>> {
    const { filters, repo } = await this.#filters(rels, true);
    const nested = await this.#nested(rels);
    const risks = new Map<string, WriteRisk>();
    const required = new Map<string, WriteRisk>();
    for (const rel of rels) {
      const filter = filters.get(rel);
      if (nested.has(rel)) risks.set(rel, "unknown");
      else if (filter === "") risks.set(rel, "none");
      else if (filter === undefined || repo === undefined) risks.set(rel, "unknown");
      else {
        if (!required.has(filter)) required.set(filter, await this.#required(filter));
        risks.set(rel, required.get(filter) ?? "unreadable");
      }
    }
    return risks;
  }

  /**
   * The git-crypt filter (`git-crypt` or `git-crypt-<key>`) covering each
   * path, "" for none and undefined, with `probeError`, when unknown; and
   * the repository the answers came from, when there is one. `fresh`
   * probes every path, neither reading nor filling the cache.
   */
  async #filters(
    rels: readonly string[],
    fresh = false,
  ): Promise<{
    readonly filters: ReadonlyMap<string, string | undefined>;
    readonly probeError: string | undefined;
    readonly repo?: Repo;
  }> {
    for (const rel of rels) {
      if (rel !== "" && (parsePath(rel) !== rel || segmentsOf(rel) === undefined)) throw new TypeError(`not a vault path: ${JSON.stringify(rel)}`);
    }
    try {
      let repo = await this.#discover();
      if (repo.kind === "repo" ? await this.#configChanged(repo) : await this.#noRepoChanged(repo, rels)) {
        this.#repo = undefined;
        repo = await this.#discover();
      }
      if (repo.kind === "none") {
        const probeError = noRepoError(repo);
        return { filters: new Map(rels.map((rel) => [rel, probeError === undefined ? "" : undefined])), probeError };
      }
      const racy = await this.#revalidate(repo, rels);
      const generation = this.#generation;
      const missing = [...new Set(fresh ? rels : rels.filter((rel) => this.#coverage.get(rel) === undefined))];
      const probed = new Map<string, string>();
      for (let i = 0; i < missing.length; i += this.#batchSize) {
        const answers = await this.#checkAttr(missing.slice(i, i + this.#batchSize));
        // Attribute files changed while git ran: these answers may predate the change.
        if (generation !== this.#generation) throw new Error("attribute files changed during the coverage probe");
        for (const [rel, filter] of answers) {
          probed.set(rel, filter);
          // An input changed too recently to trust its stat key: answer now, but do not cache.
          if (!racy && !fresh) this.#coverage.set(rel, filter);
        }
      }
      return {
        filters: new Map(rels.map((rel) => [rel, probed.get(rel) ?? this.#coverage.get(rel)])),
        probeError: undefined,
        repo,
      };
    } catch (error) {
      this.#repo = undefined;
      const probeError = error instanceof Error ? error.message.split("\n")[0] : "probe failed";
      return { filters: new Map(rels.map((rel) => [rel, undefined])), probeError };
    }
  }

  /**
   * The git-crypt filter (`git-crypt`, or `git-crypt-<key>` for a named
   * key) covering each path, "" for none and undefined when unknown, a
   * path in a repository nested under the root included (TASK-022).
   * Probed now, as `writeRisk` does. Throws as `coverage` does.
   */
  async filterOf(rels: readonly string[]): Promise<ReadonlyMap<string, string | undefined>> {
    const { filters, repo } = await this.#filters(rels, true);
    const nested = await this.#nested(rels);
    return new Map(
      rels.map((rel) => {
        const filter = filters.get(rel);
        return [rel, nested.has(rel) || (filter !== "" && repo === undefined) ? undefined : filter];
      }),
    );
  }

  /**
   * The vault-relative paths git would leave out of a commit as ignored
   * (TASK-022), asked now with `git check-ignore`, system and global
   * config off: `.gitignore` files, `info/exclude` and a repository-local
   * `core.excludesFile`. None when the vault is in no repository, when
   * git fails, or for a path it cannot judge or that lies in a
   * repository nested under the root. Throws as `coverage` does.
   */
  async ignored(rels: readonly string[]): Promise<ReadonlySet<string>> {
    for (const rel of rels) {
      if (parsePath(rel) !== rel || segmentsOf(rel) === undefined) throw new TypeError(`not a vault path: ${JSON.stringify(rel)}`);
    }
    const ignored = new Set<string>();
    if (rels.length === 0) return ignored;
    try {
      if ((await this.#discover()).kind !== "repo") return ignored;
      const { stdout } = await this.#runGit(["check-ignore", "-z", "--stdin"], `${rels.join("\0")}\0`);
      // A nested repository commits by its own rules, whatever the outer one ignores.
      const nested = await this.#nested(rels);
      const asked = new Set(rels.filter((rel) => !nested.has(rel)));
      for (const path of stdout.split("\0")) if (asked.has(path)) ignored.add(path);
    } catch {
      // Exit status 1 is git's "none is ignored"; any other failure counts the same.
      return new Set();
    }
    return ignored;
  }

  /** The paths with a `.git` entry (a folder, or a submodule's file) in a folder below the root on the way to them; a folder that cannot be read counts. */
  async #nested(rels: readonly string[]): Promise<ReadonlySet<string>> {
    const seen = new Map<string, boolean>();
    const nested = new Set<string>();
    for (const rel of rels) {
      for (const folder of ancestors(rel)) {
        if (folder === "") continue;
        let found = seen.get(folder);
        if (found === undefined) {
          try {
            found = (await statKey(join(this.#root, folder, ".git"), 0n)).key !== "absent";
          } catch {
            found = true;
          }
          seen.set(folder, found);
        }
        if (found) nested.add(rel);
      }
    }
    return nested;
  }

  /** The risk of a path under `filter`: its `filter.<filter>.required` as git's own boolean typing reads it, "unreadable" when git fails to. */
  async #required(filter: string): Promise<WriteRisk> {
    try {
      const { stdout } = await this.#runGit(["config", "--type=bool", "--get", `filter.${filter}.required`], "");
      return stdout === "true\n" ? "required" : "unrequired";
    } catch (error) {
      // Unset is exit status 1; a value that is no boolean is a readable setting git rejects.
      const { code, stderr } = error as { code?: unknown; stderr?: unknown };
      if (code === 1) return "unrequired";
      if (code === 128 && typeof stderr === "string" && stderr.includes("bad boolean config value")) return "unrequired";
      return "unreadable";
    }
  }

  /** Runs the coverage probe once without the cache: the start check (ADR-003: a failed probe refuses start). */
  async probe(): Promise<string | undefined> {
    this.#repo = undefined;
    try {
      const repo = await this.#discover();
      if (repo.kind === "none") return noRepoError(repo);
      await this.#checkAttr([""]);
      return undefined;
    } catch (error) {
      this.#repo = undefined;
      return error instanceof Error ? error.message.split("\n")[0] : "probe failed";
    }
  }

  #discover(): Promise<Repo | NoRepo> {
    this.#repo ??= this.#findRepo();
    return this.#repo;
  }

  async #findRepo(): Promise<Repo | NoRepo> {
    // Keyed before git looks, so a repository made during discovery shows as a change next time.
    const keys = new Map<string, string>();
    let keysRacy = false;
    const now = this.#now();
    for (let dir = this.#root; ; dir = dirname(dir)) {
      const key = await statKey(join(dir, ".git"), now);
      keys.set(join(dir, ".git"), key.key);
      if (key.racy) keysRacy = true;
      if (dir === dirname(dir)) break;
    }
    const none = async (): Promise<NoRepo> => {
      const racy = { value: keysRacy };
      const crypt = await gitCryptMention(this.#root, keys, now, racy);
      return { kind: "none", crypt, keys, racy: racy.value };
    };
    // No `.git` entry from the root up: git, run with no GIT_DIR, would find no work tree, so it is not asked (TASK-020).
    if ([...keys.values()].every((key) => key === "absent")) return await none();
    let stdout: string;
    try {
      ({ stdout } = await this.#runGit(
        ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel", "--git-path", "index"],
        "",
      ));
    } catch (error) {
      const stderr = typeof error === "object" && error !== null && "stderr" in error ? String(error.stderr) : "";
      // Only git's plain no-repository answer means none; a broken gitlink or a
      // filesystem boundary leaves coverage unknown.
      if (/^fatal: not a git repository \(or any of the parent directories\): \.git$/mu.test(stderr)) return await none();
      throw error;
    }
    const [commonDir, top, index] = stdout.split("\n");
    if (commonDir === undefined || top === undefined || index === undefined || commonDir === "" || top === "" || index === "") {
      throw new Error("git rev-parse gave no repository paths");
    }
    const above: string[] = [];
    for (let dir = this.#root; dir !== top && dir !== dirname(dir); ) {
      dir = dirname(dir);
      above.unshift(dir);
    }
    const config = join(commonDir, "config");
    // Keyed before reading, so a config change during the read shows as a change next time.
    const { key, racy } = await statKey(config, this.#now());
    const attributesFile = await this.#attributesFile(top);
    const inputs = [join(commonDir, "info", "attributes"), config, index];
    if (attributesFile !== undefined) inputs.push(attributesFile);
    return { kind: "repo", above, inputs, config, configKey: racy ? undefined : key };
  }

  /** The repository-local core.attributesFile, absolute, or undefined when unset. */
  async #attributesFile(top: string): Promise<string | undefined> {
    let stdout: string;
    try {
      ({ stdout } = await this.#runGit(["config", "--get", "--path", "core.attributesFile"], ""));
    } catch (error) {
      // Exit status 1 is git's "not set".
      if (typeof error === "object" && error !== null && "code" in error && error.code === 1) return undefined;
      throw error;
    }
    const value = stdout.replace(/\n$/u, "");
    if (value === "") return undefined;
    // git reads a relative path from the work tree top, where check-attr runs.
    return isAbsolute(value) ? value : join(top, value);
  }

  /**
   * True when "no repository" may be stale: a key was racy, `.git` or a
   * .gitattributes the walk read changed, or a .gitattributes above a
   * probed path appeared since. A .gitattributes too long to stat by name
   * is keyed as the walk keys it (TASK-031).
   */
  async #noRepoChanged(repo: NoRepo, rels: readonly string[]): Promise<boolean> {
    if (repo.racy) return true;
    const now = this.#now();
    const files = new Map(repo.keys);
    for (const rel of rels) {
      for (const folder of ancestors(rel)) {
        const file = join(this.#root, folder, ".gitattributes");
        if (!files.has(file)) files.set(file, "absent");
      }
    }
    for (const [file, key] of files) {
      const seen = await statKey(file, now).catch(async (error: unknown) => {
        if (errorCode(error) !== "ENAMETOOLONG" || basename(file) !== ".gitattributes") throw error;
        return { key: await longAttributesKey(file), racy: false };
      });
      if (seen.racy || seen.key !== key) return true;
    }
    return false;
  }

  /** True when the config changed since discovery read core.attributesFile from it. */
  async #configChanged(repo: Repo): Promise<boolean> {
    if (repo.configKey === undefined) return true;
    return (await statKey(repo.config, this.#now())).key !== repo.configKey;
  }

  /**
   * Drops all cached coverage when an input that applies to `rels` changed
   * since it was last seen. True when an input is racy: its key still
   * detects a change, but a same-stat rewrite could follow, so answers
   * from this probe must not be cached.
   */
  async #revalidate(repo: Repo, rels: readonly string[]): Promise<boolean> {
    const files = new Set([...repo.inputs, ...repo.above.map((dir) => join(dir, ".gitattributes"))]);
    for (const rel of rels) {
      for (const folder of ancestors(rel)) files.add(join(this.#root, folder, ".gitattributes"));
    }
    const now = this.#now();
    let changed = false;
    let racy = false;
    const keys = new Map<string, string>();
    for (const file of files) {
      const stat = await statKey(file, now);
      const seen = this.#attributeKeys.get(file);
      if (seen !== undefined && seen !== stat.key) changed = true;
      keys.set(file, stat.key);
      if (stat.racy) racy = true;
    }
    // A cached path's attribute files were all recorded before it was probed, so an unseen file affects none.
    if (changed || this.#attributeKeys.size + keys.size > this.#maxEntries) {
      this.#coverage.clear();
      this.#attributeKeys.clear();
      this.#generation += 1;
    }
    // More attribute files than the bound: track none, so this probe's answers are not cached either.
    if (keys.size > this.#maxEntries) return true;
    for (const [file, key] of keys) this.#attributeKeys.set(file, key);
    return racy;
  }

  /** The git-crypt filter of each path, "" when its filter attribute names none. */
  async #checkAttr(rels: readonly string[]): Promise<Map<string, string>> {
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
    const out = new Map<string, string>();
    for (const [i, rel] of rels.entries()) {
      const value = answers.get(asked[i] ?? "");
      if (value === undefined) throw new Error("git check-attr skipped a path");
      out.set(rel, value === "git-crypt" || value.startsWith("git-crypt-") ? value : "");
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
