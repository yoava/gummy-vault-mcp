import { execFile } from "node:child_process";
import type { BigIntStats, Dirent } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { type Document, isMap, isScalar, parseDocument, visit } from "yaml";

import type { FileFacts, Tri } from "../contracts.js";
import { closeQuietly, errorCode, validSegment } from "../resolver/fd.js";
import { fileFlags } from "../fs/flags.js";
import { fold } from "../view/fold.js";
import { parseRel } from "../view/path.js";
import { type BodyTags, bodyTags } from "./markdown-tags.js";
import { costlyToFold, isSureTagBody, normalizeTag } from "./tags.js";
import { extensionOf } from "./vault.js";

/** The stat fields that must all match for cached content facts to be reused (ADR-003 cache). */
export type FileStat = Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs">;

/** Facts derived from a file's bytes. */
export type ContentFacts = Pick<FileFacts, "properties" | "tags" | "maybeTags" | "encrypted">;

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

export interface FactStoreOptions {
  /** The vault root, absolute and realpath'd. */
  readonly root: string;
  /** Notes larger than this have unknown properties and tags. */
  readonly maxContentBytes: number;
  /** Bound on cached paths; the default matches the default `bounds.searchFiles`, so one full search pass stays cached. */
  readonly maxEntries?: number;
  /** Bound on the summed size of the files whose content facts are cached, which bounds the facts' size. */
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
 * Aliases beyond this make frontmatter unparseable: the parser resolves
 * each against every node before it, so many cost quadratic time (AC-6).
 */
export const MAX_ALIASES = 100;

/**
 * Frontmatter longer than this, in UTF-8 bytes, is not parsed: its
 * properties and tags are unknown. YAML parsing grows faster than linearly
 * and runs synchronously, so one large note would stall every request.
 */
export const MAX_FRONTMATTER_BYTES = 64 * 1024;
const EMPTY_TAGS: ReadonlySet<string> = new Set();
/** A plain scalar YAML 1.1 readers take as a boolean, null, number or date, where YAML 1.2 keeps a string. */
const YAML_1_1_SCALAR =
  /^(?:y|n|yes|no|on|off|true|false|null|[-+]?(?:0x[0-9a-f_]+|0b[01_]+|[0-9][0-9_]*(?::[0-5]?[0-9])*(?:\.[0-9_]*)?(?:e[-+]?[0-9]+)?)|[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}.*)$/iu;
const UNKNOWN: ContentFacts = { properties: "unknown", tags: "unknown", maybeTags: EMPTY_TAGS, encrypted: undefined };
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
 * ciphertext, invalid UTF-8, a second byte order mark, unparseable
 * frontmatter, a duplicate or non-string top-level key, a YAML merge key
 * (`<<`) anywhere, frontmatter over MAX_FRONTMATTER_BYTES, and notes over
 * `maxBytes` make properties and tags unknown (ADR-003). Where readers may split frontmatter differently
 * (`otherSplits`), a tag is sure only when every split makes it sure, and
 * a split whose tags are unknown makes the note's tags unknown. An explicit
 * YAML tag in a split's frontmatter leaves its declared tags maybe, and more
 * than MAX_ALIASES aliases make it unparseable. A tag or
 * frontmatter key with more than MAX_MARK_RUN combining marks in a row
 * makes tags unknown.
 */
export function contentFacts(bytes: Uint8Array | undefined, markdown: boolean, maxBytes: number): ContentFacts {
  const encrypted = bytes === undefined ? undefined : startsWith(bytes, GITCRYPT_HEADER);
  if (!markdown) return { properties: EMPTY_PROPERTIES, tags: EMPTY_TAGS, maybeTags: EMPTY_TAGS, encrypted };
  if (bytes === undefined || encrypted === true || bytes.length > maxBytes) return { ...UNKNOWN, encrypted };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return { ...UNKNOWN, encrypted };
  }
  // Decoding strips one byte order mark; Obsidian strips a second, other readers none: where the note starts is unsettled.
  if (text.startsWith("\uFEFF")) return { ...UNKNOWN, encrypted };
  // A reader that ends lines at a lone CR may find other frontmatter, so its declared tags are unknown.
  if (text.startsWith("---") && /\r(?!\n)/u.test(text)) return { ...UNKNOWN, encrypted };
  const split = splitFrontmatter(text);
  if (split === undefined) return { ...UNKNOWN, encrypted };
  const parsed = splitProperties(split);
  if (parsed === undefined) return { ...UNKNOWN, encrypted };
  const { properties } = parsed;
  const strictBody = bodyTags(split.body);
  const strict = strictBody === undefined ? undefined : rawTags(parsed, strictBody);
  if (strict === undefined) return { properties, tags: "unknown", maybeTags: EMPTY_TAGS, encrypted };
  const readings = [strict];
  for (const other of otherSplits(text)) {
    const otherParsed = splitProperties(other);
    // A split that moves only the frontmatter's end keeps the strict body: scan it once.
    const inline = other.body === split.body ? strictBody : bodyTags(other.body);
    const found = otherParsed === undefined || inline === undefined ? undefined : rawTags(otherParsed, inline);
    if (found === undefined) return { properties, tags: "unknown", maybeTags: EMPTY_TAGS, encrypted };
    readings.push(found);
  }
  // Folding a long run of combining marks takes quadratic time (AC-6): such a tag makes tags unknown.
  if (readings.some((reading) => reading.sure.some(costlyToFold) || reading.maybe.some(costlyToFold))) {
    return { properties, tags: "unknown", maybeTags: EMPTY_TAGS, encrypted };
  }
  // A tag is sure only when every reading of the note makes it sure.
  const sureSets = readings.map((reading) => new Set(reading.sure));
  const sureRaw = new Set(strict.sure.filter((raw) => sureSets.every((set) => set.has(raw))));
  const tags = new Set<string>();
  const unsure = readings.flatMap((reading) => [...reading.maybe, ...reading.sure.filter((raw) => !sureRaw.has(raw))]);
  for (const raw of sureRaw) {
    const [folded] = normalizeTag(raw);
    if (folded === undefined) continue;
    // A viewer that only lowercases may read another tag ("ß", "ﬁ", final sigma); Obsidian keeps U+FE0F, the fold drops it.
    if (folded === plainLower(raw)) tags.add(folded);
    else unsure.push(raw);
  }
  const maybeTags = new Set(unsure.flatMap(normalizeTag).filter((tag) => !tags.has(tag)));
  return { properties, tags, maybeTags, encrypted };
}

/** True when the bytes start with the git-crypt header: ciphertext on disk. */
export function hasGitCryptHeader(bytes: Uint8Array): boolean {
  return startsWith(bytes, GITCRYPT_HEADER);
}

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
  return bytes.length >= prefix.length && prefix.every((byte, i) => bytes[i] === byte);
}

/** A note split into its frontmatter YAML, if any, and its body. */
interface Split {
  readonly yaml: string | undefined;
  readonly body: string;
}

/**
 * Frontmatter is a first line "---" up to the next line "---", either
 * with trailing blanks; undefined when it is never closed.
 */
function splitFrontmatter(text: string): Split | undefined {
  const open = /^---[ \t]*\r?\n/u.exec(text);
  if (open === null) return { yaml: undefined, body: text };
  const rest = text.slice(open[0].length);
  const close = /(?:^|\r?\n)---[ \t]*(?:\r?\n|$)/u.exec(rest);
  if (close === null) return undefined;
  return { yaml: rest.slice(0, close.index), body: rest.slice(close.index + close[0].length) };
}

/**
 * The other splits readers may make of a note opening with "---", unless
 * its markers are exact and no YAML line starts with "---": the whole note
 * as body (a reader refusing the markers), and frontmatter from the first
 * line to the next line starting with "---", the body after those three
 * characters (Obsidian's metadata parser, Codex review of 3d846fd).
 */
function otherSplits(text: string): Split[] {
  if (!text.startsWith("---")) return [];
  const lineEnd = text.indexOf("\n");
  if (lineEnd < 0) return [];
  const rest = text.slice(lineEnd + 1);
  const close = /(?:^|\r?\n)---/u.exec(rest);
  const after = close === null ? "" : rest.slice(close.index + close[0].length);
  if (/^---\r?\n/u.test(text) && close !== null && /^(?:\r?\n|$)/u.test(after)) return [];
  const whole: Split = { yaml: undefined, body: text };
  if (close === null) return [whole];
  // A blank rest of the closing line holds no tag and changes no later line: drop it, so the body can match the strict one.
  const blankRest = /^[ \t]*\r?\n/u.exec(after);
  return [whole, { yaml: rest.slice(0, close.index), body: blankRest === null ? after : after.slice(blankRest[0].length) }];
}

/** A split's parsed frontmatter. */
interface Parsed {
  readonly properties: ReadonlyMap<string, unknown>;
  /** Whether a viewer may reject YAML the parser accepts: it holds an explicit tag (`!!binary x`). */
  readonly doubtful: boolean;
}

const NO_FRONTMATTER: Parsed = { properties: EMPTY_PROPERTIES, doubtful: false };

/** Parsed frontmatter of a split: empty without frontmatter, undefined when unknown. */
function splitProperties(split: Split): Parsed | undefined {
  if (split.yaml === undefined) return NO_FRONTMATTER;
  if (Buffer.byteLength(split.yaml, "utf8") > MAX_FRONTMATTER_BYTES) return undefined;
  return parseProperties(split.yaml);
}

/** Raw declared and inline tags of one reading, not yet folded; undefined when unknown. Doubtful frontmatter declares only maybe tags. */
function rawTags(parsed: Parsed, inline: BodyTags): { readonly sure: string[]; readonly maybe: string[] } | undefined {
  const declared = declaredTags(parsed.properties);
  if (declared === undefined) return undefined;
  const declaredSure = parsed.doubtful ? [] : declared.sure;
  const declaredMaybe = parsed.doubtful ? [...declared.sure, ...declared.maybe] : declared.maybe;
  return { sure: [...declaredSure, ...inline.sure], maybe: [...declaredMaybe, ...inline.maybe] };
}

/** A tag as a viewer that only lowercases reads it, without "#". */
function plainLower(raw: string): string {
  return raw.replace(/^#+/u, "").normalize("NFC").toLowerCase();
}

/** Top-level frontmatter keys to typed values, or undefined when unparseable or ambiguous. */
function parseProperties(yaml: string): Parsed | undefined {
  if (yaml.trim() === "") return NO_FRONTMATTER;
  try {
    // The parser's own duplicate check compares every key with every earlier one; hasDuplicateKey is linear.
    const doc = parseDocument(yaml, { uniqueKeys: false, prettyErrors: false });
    if (doc.errors.length > 0 || doc.warnings.length > 0) return undefined;
    if (doc.contents === null) return NO_FRONTMATTER;
    if (!isMap(doc.contents)) return undefined;
    if (!doc.contents.items.every(({ key }) => isScalar(key) && typeof key.value === "string")) return undefined;
    // YAML 1.2 keeps `<<` as a plain key, but YAML 1.1 readers such as Obsidian's merge it: the facts would differ.
    if (hasAmbiguousKey(doc) || hasDuplicateKey(doc)) return undefined;
    const { tagged, aliases } = nodeMarks(doc);
    if (aliases > MAX_ALIASES) return undefined;
    const js: unknown = doc.toJS({ maxAliasCount: 100 });
    if (typeof js !== "object" || js === null) return undefined;
    return { properties: new Map(Object.entries(js)), doubtful: tagged };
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

/**
 * Whether any node, key or value at any depth, carries an explicit tag
 * (Obsidian rejects some the parser accepts, such as `!!binary x`), and how
 * many aliases the document holds.
 */
function nodeMarks(doc: Document): { tagged: boolean; aliases: number } {
  let tagged = false;
  let aliases = 0;
  visit(doc, {
    Alias() {
      aliases++;
    },
    Node(_, node) {
      if (node.tag !== undefined) tagged = true;
    },
  });
  return { tagged, aliases };
}

/**
 * True when a mapping at any depth holds two keys the parser's `uniqueKeys`
 * check calls equal: the same node, or scalars with the same value.
 */
function hasDuplicateKey(doc: Document): boolean {
  let found = false;
  visit(doc, {
    Map(_, map) {
      const seen = new Set<unknown>();
      for (const { key } of map.items) {
        const value: unknown = isScalar(key) ? key.value : key;
        if (seen.has(value)) {
          found = true;
          return visit.BREAK;
        }
        seen.add(value);
      }
      return undefined;
    },
  });
  return found;
}

/**
 * Raw tags from every frontmatter key that folds to `tags` or the legacy
 * `tag`, united, so no spelling of the key hides a tag from a restriction.
 * Only the key `tags` gives sure tags, and only when no other key folds to
 * `tags` (Obsidian takes the first key in any case): `tag` is no default
 * property since Obsidian 1.9, and other spellings are unsettled (TASK-009).
 */
function declaredTags(properties: ReadonlyMap<string, unknown>): { sure: string[]; maybe: string[] } | undefined {
  // A key too costly to fold might be a spelling of `tags` (AC-6).
  if ([...properties.keys()].some(costlyToFold)) return undefined;
  const keys = [...properties].map(([key, value]) => ({ key, value, folded: fold(key) }));
  const single = keys.filter(({ folded }) => folded === "tags").length === 1;
  const sure: string[] = [];
  const maybe: string[] = [];
  for (const { key, value, folded } of keys) {
    if (folded !== "tags" && folded !== "tag") continue;
    const found = frontmatterTags(value);
    if (found === undefined) return undefined;
    const exact = single && key === "tags";
    sure.push(...(exact ? found.sure : []));
    maybe.push(...found.maybe, ...(exact ? [] : found.sure));
  }
  return { sure, maybe };
}

/**
 * Frontmatter tags: a list of strings or one string. An item or string
 * that is one tag without "#" is sure; anything else (several words, a
 * leading "#", numerals only, a word YAML 1.1 reads as a boolean, number
 * or date) is split on commas and spaces into maybe tags. A value that is
 * not text is undefined.
 */
function frontmatterTags(value: unknown): { sure: string[]; maybe: string[] } | undefined {
  if (value === undefined || value === null) return { sure: [], maybe: [] };
  const items: unknown[] = Array.isArray(value) ? value : [value];
  const sure: string[] = [];
  const maybe: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") return undefined;
    if (isSureTagBody(item) && !YAML_1_1_SCALAR.test(item)) sure.push(item);
    else maybe.push(...item.split(/[\s,]+/u));
  }
  return { sure, maybe };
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

/**
 * The first .gitattributes under `root` that mentions git-crypt, walking as
 * the resolver does: dot folders and refused names skipped, symlinks never followed. Each
 * file's stat key goes into `keys` before it is read, and its racy state
 * into `racy`.
 */
async function gitCryptMention(root: string, keys: Map<string, string>, now: bigint, racy: { value: boolean }): Promise<string | undefined> {
  const pending = [""];
  for (let rel = pending.pop(); rel !== undefined; rel = pending.pop()) {
    let children: Dirent[];
    try {
      children = await readdir(rel === "" ? root : join(root, rel), { withFileTypes: true });
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw error;
    }
    for (const child of children) {
      const path = rel === "" ? child.name : `${rel}/${child.name}`;
      if (child.name === ".gitattributes" && child.isFile()) {
        const key = await statKey(join(root, path), now);
        keys.set(join(root, path), key.key);
        if (key.racy) racy.value = true;
        if (await mentionsGitCrypt(join(root, path))) return path;
      } else if (child.isDirectory() && !child.name.startsWith(".") && validSegment(child.name)) {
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
  return markdown ? { ...UNKNOWN, encrypted } : { properties: EMPTY_PROPERTIES, tags: EMPTY_TAGS, maybeTags: EMPTY_TAGS, encrypted };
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
 * content facts also by the summed size of their files. "No repository" is
 * rechecked on each probe against `.git` and the .gitattributes it saw.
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
  readonly #coverage: Lru<boolean>;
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
      (cached) => Number(cached.stat.size),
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
    for (const [i, entry] of entries.entries()) {
      const path = paths[i]?.path ?? "";
      contents.push(
        entry.kind === "folder"
          ? { properties: EMPTY_PROPERTIES, tags: EMPTY_TAGS, maybeTags: EMPTY_TAGS, encrypted: false }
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
      this.#content.set(path, { stat: entry.stat, markdown: entry.markdown, facts });
    }
    return facts;
  }

  /**
   * Whether a filter=git-crypt or filter=git-crypt-<key> attribute covers
   * each vault-relative path: false for every path when the vault is not in
   * a git work tree and no .gitattributes under the root mentions
   * git-crypt; undefined with `probeError` when it does or the probe fails.
   */
  async coverage(rels: readonly string[]): Promise<Coverage> {
    for (const rel of rels) {
      if (rel !== "" && parseRel(rel) !== rel) throw new TypeError(`not a vault path: ${JSON.stringify(rel)}`);
    }
    try {
      let repo = await this.#discover();
      if (repo.kind === "repo" ? await this.#configChanged(repo) : await this.#noRepoChanged(repo, rels)) {
        this.#repo = undefined;
        repo = await this.#discover();
      }
      if (repo.kind === "none") {
        const probeError = noRepoError(repo);
        return { covered: new Map(rels.map((rel) => [rel, probeError === undefined ? false : undefined])), probeError };
      }
      const racy = await this.#revalidate(repo, rels);
      const generation = this.#generation;
      const missing = [...new Set(rels.filter((rel) => this.#coverage.get(rel) === undefined))];
      const fresh = new Map<string, boolean>();
      for (let i = 0; i < missing.length; i += this.#batchSize) {
        const answers = await this.#checkAttr(missing.slice(i, i + this.#batchSize));
        // Attribute files changed while git ran: these answers may predate the change.
        if (generation !== this.#generation) throw new Error("attribute files changed during the coverage probe");
        for (const [rel, covered] of answers) {
          fresh.set(rel, covered);
          // An input changed too recently to trust its stat key: answer now, but do not cache.
          if (!racy) this.#coverage.set(rel, covered);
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
      if (/^fatal: not a git repository \(or any of the parent directories\): \.git$/mu.test(stderr)) {
        const racy = { value: keysRacy };
        const crypt = await gitCryptMention(this.#root, keys, now, racy);
        return { kind: "none", crypt, keys, racy: racy.value };
      }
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
   * probed path appeared since.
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
      const seen = await statKey(file, now);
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
