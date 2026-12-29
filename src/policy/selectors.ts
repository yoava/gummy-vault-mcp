import ignore, { type Ignore } from "ignore";

import type { FileFacts, Tri } from "../contracts.js";
import { patternProblem } from "../view/grants.js";
import { fold, looseFold, skeleton } from "../view/fold.js";
import { isTagBody } from "./tags.js";
import { spelledExtension } from "./vault.js";

/**
 * What a selector may test (ADR-003); "not" marks a negation anywhere below,
 * "?" a path or name glob using "?", "**" one with more than FOLDER_WILDCARDS.
 */
export type SelectorKind = "path" | "name" | "extension" | "property" | "tag" | "gitCrypt" | "not" | "?" | "**";

/** Selector kinds an allow may not use: content facts and negation (ADR-003). */
export const ALLOW_FORBIDDEN: readonly SelectorKind[] = ["property", "tag", "gitCrypt", "not"];

/**
 * A limit or deny may not use "?": the matcher takes it for one UTF-16
 * code unit, so it misses a character outside the BMP (an emoji), and
 * after folding or removing ignorables a name's length changes.
 */
export const RESTRICTION_FORBIDDEN: readonly SelectorKind[] = ["?"];

/**
 * Most "**" segments in one path glob. The matcher backtracks over each, so
 * one decision on a path a caller made up grows about sixfold per "**": three
 * take under 0.1 s, five several seconds, and no time limit can interrupt it.
 */
export const FOLDER_WILDCARDS = 3;

/** True when any form the matchers compile has more than FOLDER_WILDCARDS "**" segments; "***" compiles alike. */
function hasManyFolderWildcards(pattern: string): boolean {
  return [exactForm(pattern), fold(pattern), lowerForm(pattern), skeleton(pattern)].some(
    (form) => form.split("/").filter((segment) => /^\*{2,}$/u.test(segment.trim())).length > FOLDER_WILDCARDS,
  );
}

/** True when a glob holds an unescaped "?". */
export function hasSingleWildcard(pattern: string): boolean {
  return /(?<!\\)(?:\\\\)*\?/u.test(pattern);
}

/**
 * A compiled selector. `match` is three-valued: undefined when a fact it
 * needs is unknown. `wide` is true for limits and denies, where a path or
 * name matches when its exact, its case-folded form or its skeleton (as a
 * Linux casefold folder compares names) matches; false for allows, where
 * the exact and the case-folded form must both match. `not` flips `wide`
 * below it, so a negated path in a restriction is read narrowly and the
 * restriction still matches every case variant.
 */
export interface Selector {
  match(facts: FileFacts, wide: boolean): Tri;
  /** Nesting depth, through named selectors: 1 for a single test. */
  readonly depth: number;
  /** Tests and combinators with every name written out, so diff's inlined form stays bounded. */
  readonly size: number;
  /** Every kind used, through named selectors too. */
  readonly uses: ReadonlySet<SelectorKind>;
  /** Case-folded frontmatter keys a property selector reads, through named selectors too; absent when none. */
  readonly properties?: ReadonlySet<string>;
}

/** Deepest selector nesting a configuration may use, through names. */
export const MAX_SELECTOR_DEPTH = 32;
/** Most tests and combinators one selector may expand to, through names. */
export const MAX_SELECTOR_SIZE = 10_000;
/** Estimated bytes one glob matcher's path cache may retain before it is rebuilt. */
export const MATCHER_BYTES = 1 << 20;
/** Per cached entry: the result object, the key's header and the property slot. */
const ENTRY_BYTES = 192;

const KEYS = ["path", "name", "extension", "property", "tag", "gitCrypt", "all", "any", "not"] as const;
type Key = (typeof KEYS)[number];

/** Kleene conjunction. */
export function and(values: Iterable<Tri>): Tri {
  let unknown = false;
  for (const value of values) {
    if (value === false) return false;
    if (value === undefined) unknown = true;
  }
  return unknown ? undefined : true;
}

/** Kleene disjunction. */
export function or(values: Iterable<Tri>): Tri {
  let unknown = false;
  for (const value of values) {
    if (value === true) return true;
    if (value === undefined) unknown = true;
  }
  return unknown ? undefined : false;
}

/** Kleene negation: not unknown is unknown. */
export function not(value: Tri): Tri {
  return value === undefined ? undefined : !value;
}

/** Renders a problem location: `a.b` for plain keys, `a["odd key"]` otherwise. */
export function at(base: string, key: string | number): string {
  if (typeof key === "number") return `${base}[${String(key)}]`;
  return /^[A-Za-z0-9_-]+$/u.test(key) ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Named selectors and the parser for inline ones (ADR-003). A name may be
 * used wherever a selector may, before or after its definition; an unknown
 * name or a cycle among names is a problem. Problems are appended to the
 * given list, each prefixed by its location; a selector with a problem
 * parses to undefined.
 */
export class Selectors {
  readonly #raw: ReadonlyMap<string, unknown>;
  readonly #compiled = new Map<string, Selector | "resolving" | "failed">();
  readonly #problems: string[];
  readonly #recorded: boolean;

  /** `recorded`: see loadRules; a glob is then not judged in its skeleton form, which 0.4 did not know. */
  constructor(named: unknown, problems: string[], recorded = false) {
    this.#problems = problems;
    this.#recorded = recorded;
    const raw = new Map<string, unknown>();
    if (named !== undefined && !isRecord(named)) problems.push("selectors: must be a mapping of names to selectors");
    else if (named !== undefined) for (const [name, value] of Object.entries(named)) raw.set(name, value);
    this.#raw = raw;
    for (const name of raw.keys()) this.#resolve(name, [], at("selectors", name), 0);
  }

  /** Parses a rule's `files`: an inline selector or the name of one. */
  parse(input: unknown, where: string): Selector | undefined {
    return this.#parse(input, where, [], 0);
  }

  #resolve(name: string, stack: readonly string[], where: string, level: number): Selector | undefined {
    const state = this.#compiled.get(name);
    if (state === "failed") return undefined;
    if (state === "resolving") {
      const cycle = [...stack.slice(stack.indexOf(name)), name].map((n) => JSON.stringify(n)).join(" -> ");
      this.#problems.push(`${where}: named selectors form a cycle: ${cycle}`);
      return undefined;
    }
    if (state !== undefined) return state;
    if (!this.#raw.has(name)) {
      this.#problems.push(`${where}: unknown selector ${JSON.stringify(name)}`);
      return undefined;
    }
    this.#compiled.set(name, "resolving");
    const parsed = this.#parse(this.#raw.get(name), at("selectors", name), [...stack, name], level);
    // A name used twice is evaluated once per file, so nested names never multiply the work.
    const selector = parsed === undefined ? undefined : memoized(parsed);
    this.#compiled.set(name, selector ?? "failed");
    return selector;
  }

  /** `level` counts the selectors above this one, so recursion stops at the depth bound. */
  #parse(input: unknown, where: string, stack: readonly string[], level: number): Selector | undefined {
    if (level >= MAX_SELECTOR_DEPTH) {
      this.#problems.push(`${where}: selectors nest deeper than ${String(MAX_SELECTOR_DEPTH)}, through names`);
      return undefined;
    }
    if (typeof input === "string") return this.#resolve(input, stack, where, level);
    if (!isRecord(input)) {
      this.#problems.push(`${where}: must be a selector or the name of one`);
      return undefined;
    }
    const keys = Object.keys(input);
    const unknown = keys.filter((key) => !(KEYS as readonly string[]).includes(key));
    for (const key of unknown) this.#problems.push(`${where}: unknown key ${JSON.stringify(key)}`);
    const known = keys.filter((key): key is Key => (KEYS as readonly string[]).includes(key));
    if (known.length !== 1) {
      if (unknown.length === 0 || known.length > 1) {
        this.#problems.push(`${where}: must have exactly one of ${KEYS.join(", ")}`);
      }
      return undefined;
    }
    const [key] = known as [Key];
    const value = input[key];
    const inner = at(where, key);
    const parsed = this.#parseKey(key, value, inner, stack, level);
    if (parsed !== undefined && (parsed.depth > MAX_SELECTOR_DEPTH || parsed.size > MAX_SELECTOR_SIZE)) {
      this.#problems.push(
        `${where}: nests deeper than ${String(MAX_SELECTOR_DEPTH)} or expands to more than ${String(MAX_SELECTOR_SIZE)} selectors, through names`,
      );
      return undefined;
    }
    return unknown.length === 0 ? parsed : undefined;
  }

  #parseKey(key: Key, value: unknown, where: string, stack: readonly string[], level: number): Selector | undefined {
    switch (key) {
      case "path":
        return globSelector("path", value, where, this.#problems, this.#recorded);
      case "name":
        return globSelector("name", value, where, this.#problems, this.#recorded);
      case "extension":
        return extensionSelector(value, where, this.#problems);
      case "property":
        return propertySelector(value, where, this.#problems);
      case "tag":
        return tagSelector(value, where, this.#problems);
      case "gitCrypt":
        return gitCryptSelector(value, where, this.#problems);
      case "all":
      case "any":
        return this.#combine(key, value, where, stack, level);
      case "not": {
        const child = this.#parse(value, where, stack, level + 1);
        if (child === undefined) return undefined;
        return {
          match: (facts, wide) => not(child.match(facts, !wide)),
          depth: child.depth + 1,
          size: child.size + 1,
          uses: new Set<SelectorKind>([...child.uses, "not"]),
          ...propertiesOf([child]),
        };
      }
    }
  }

  #combine(key: "all" | "any", value: unknown, where: string, stack: readonly string[], level: number): Selector | undefined {
    if (!Array.isArray(value) || value.length === 0) {
      this.#problems.push(`${where}: must be a non-empty list of selectors`);
      return undefined;
    }
    const children = value.map((item, index) => this.#parse(item, at(where, index), stack, level + 1));
    if (children.some((child) => child === undefined)) return undefined;
    const parts = children as Selector[];
    const join = key === "all" ? and : or;
    return {
      // Lazy, so the join stops at the first deciding part.
      match: (facts, wide) => join(matches(parts, facts, wide)),
      depth: 1 + Math.max(...parts.map((part) => part.depth)),
      size: parts.reduce((sum, part) => sum + part.size, 1),
      uses: new Set(parts.flatMap((part) => [...part.uses])),
      ...propertiesOf(parts),
    };
  }
}

function* matches(parts: readonly Selector[], facts: FileFacts, wide: boolean): Generator<Tri> {
  for (const part of parts) yield part.match(facts, wide);
}

/** The selector with its answers kept per facts object and mode, for as long as the facts live. */
function memoized(selector: Selector): Selector {
  const answers = new WeakMap<FileFacts, Map<boolean, Tri>>();
  return {
    ...selector,
    match: (facts, wide) => {
      let known = answers.get(facts);
      if (known === undefined) {
        known = new Map();
        answers.set(facts, known);
      }
      if (known.has(wide)) return known.get(wide);
      const answer = selector.match(facts, wide);
      known.set(wide, answer);
      return answer;
    },
  };
}

/** The property keys the parts read, as a spreadable field. */
function propertiesOf(parts: readonly Selector[]): { properties?: ReadonlySet<string> } {
  const keys = parts.flatMap((part) => [...(part.properties ?? [])]);
  return keys.length === 0 ? {} : { properties: new Set(keys) };
}

function strings(value: unknown, where: string, problems: string[]): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    problems.push(`${where}: must be a non-empty list of strings`);
    return undefined;
  }
  const before = problems.length;
  value.forEach((item, index) => {
    if (typeof item !== "string" || item === "") {
      problems.push(`${at(where, index)}: must be a non-empty string`);
    }
  });
  return problems.length > before ? undefined : (value as string[]);
}

/** A gitignore matcher; see boundedMatcher. */
export interface Matcher {
  ignores(rel: string): boolean;
}

interface Globs {
  readonly exact: Matcher;
  readonly folded: Matcher;
  /** Lowercase only: full folding expands "ß" to "ss", which a "?" cannot cover. */
  readonly lower: Matcher;
  /** The library's own case-insensitive match, whose "?" covers a letter that lowercases to two ("İ"). */
  readonly caseless: Matcher;
  /** The skeleton (`skeleton` in fold.ts): the spellings a Linux casefold folder opens as the same name. */
  readonly skeleton: Matcher;
}

/**
 * Upper bound on what one test adds to the library's cache: an entry per
 * segment, each keyed by a prefix no longer than the path, at two bytes a
 * character.
 */
export function cacheCost(rel: string): number {
  let segments = 1;
  for (let slash = rel.indexOf("/"); slash !== -1; slash = rel.indexOf("/", slash + 1)) segments++;
  return segments * (2 * rel.length + ENTRY_BYTES);
}

/**
 * A matcher from `make`, replaced by a fresh one once its tests' cacheCost
 * reaches `budget`: the library caches every path and parent it tested for
 * the matcher's life, and a selector lives as long as the server. Between
 * tests, a matcher retains less than `budget`.
 */
export function boundedMatcher(make: () => Ignore, budget = MATCHER_BYTES): Matcher {
  let current = make();
  let spent = 0;
  return {
    ignores: (rel) => {
      try {
        return current.ignores(rel);
      } finally {
        spent += cacheCost(rel);
        if (spent >= budget) {
          current = make();
          spent = 0;
        }
      }
    },
  };
}

/**
 * `path` globs are gitignore-style over the vault-relative path and match
 * a path or any folder above it; `name` globs match the final segment.
 * Negation is written with `not`, so a leading "!" is refused.
 */
function globSelector(kind: "path" | "name", value: unknown, where: string, problems: string[], recorded: boolean): Selector | undefined {
  const patterns = strings(value, where, problems);
  if (patterns === undefined) return undefined;
  const before = problems.length;
  patterns.forEach((pattern, index) => {
    // Each form the matchers compile is checked, so normalizing cannot uncover a "!" the raw pattern hid.
    const problem = [pattern, exactForm(pattern), fold(pattern), lowerForm(pattern), ...(recorded ? [] : [skeleton(pattern)])]
      .map((form) => globProblem(kind, form))
      .find((found) => found !== undefined);
    if (problem !== undefined) {
      problems.push(`${at(where, index)}: ${JSON.stringify(pattern)} ${problem}`);
    }
  });
  if (problems.length > before) return undefined;
  const matcher = (ignorecase: boolean, form: (text: string) => string): Matcher =>
    boundedMatcher(() => ignore({ ignorecase }).add(patterns.map(form)));
  const globs: Globs = {
    exact: matcher(false, exactForm),
    folded: matcher(false, fold),
    lower: matcher(false, lowerForm),
    caseless: matcher(true, exactForm),
    skeleton: matcher(false, skeleton),
  };
  const subject = kind === "path" ? pathSubject : nameSubject;
  return {
    match: (facts, wide) => {
      const rel = subject(facts);
      const exact = test(globs.exact, exactForm(rel));
      const folded = test(globs.folded, fold(rel));
      if (!wide) return and([exact, folded]);
      return or([
        exact,
        folded,
        test(globs.lower, lowerForm(rel)),
        test(globs.caseless, exactForm(rel)),
        test(globs.skeleton, skeleton(rel)),
      ]);
    },
    depth: 1,
    size: 1,
    uses: new Set<SelectorKind>([
      kind,
      ...(patterns.some(hasSingleWildcard) ? ["?" as const] : []),
      ...(patterns.some(hasManyFolderWildcards) ? ["**" as const] : []),
    ]),
  };
}

/** NFC without U+FE0F, so an emoji matches with or without its variation selector (R62) in both modes. */
export function exactForm(text: string): string {
  return text.normalize("NFC").replaceAll("\uFE0F", "");
}

/** Lowercase without expansion, so a restriction also matches where full folding changes a string's length. */
function lowerForm(text: string): string {
  return exactForm(text).toLowerCase().replaceAll("\u03C2", "\u03C3");
}

function globProblem(kind: "path" | "name", pattern: string): string | undefined {
  if (pattern.startsWith("!")) return 'must not start with "!"; use "not", or escape a literal one as "\\!"';
  const problem = patternProblem(pattern);
  if (problem !== undefined) return problem;
  if (kind === "name" && pattern.includes("/")) return 'must not contain "/"; a name is the final segment';
  // The matcher never matches these: a vault path has no "." or ".." segment and is never "/" itself.
  if (kind === "path" && (pattern === "/" || pattern.split("/").some((segment) => segment === "." || segment === ".."))) {
    return 'never matches: a path pattern must not be "/" or have a "." or ".." segment; use "**" for every path';
  }
  return undefined;
}

/** A folder is tested with a trailing "/" so folder-only globs apply. */
function pathSubject(facts: FileFacts): string {
  return facts.kind === "folder" ? `${facts.path}/` : facts.path;
}

function nameSubject(facts: FileFacts): string {
  return facts.path.slice(facts.path.lastIndexOf("/") + 1);
}

/** A matcher error (the root, an invalid path) is unknown: it matches restrictions, never an allow. */
function test(globs: Matcher, rel: string): Tri {
  try {
    return globs.ignores(rel);
  } catch {
    return undefined;
  }
}

/**
 * Extensions are written with or without the leading dot. Like paths, a
 * restriction matches the exact or the case-folded extension or its
 * skeleton, an allow the exact and the case-folded one.
 */
function extensionSelector(value: unknown, where: string, problems: string[]): Selector | undefined {
  const items = strings(value, where, problems);
  if (items === undefined) return undefined;
  const exact = new Set<string>();
  const folded = new Set<string>();
  const skeletons = new Set<string>();
  const before = problems.length;
  items.forEach((item, index) => {
    const bare = item.startsWith(".") ? item.slice(1) : item;
    if (bare === "" || bare.includes(".") || bare.includes("/")) {
      problems.push(`${at(where, index)}: ${JSON.stringify(item)} must be one extension, like "md"`);
    }
    exact.add(exactForm(bare));
    folded.add(fold(bare));
    skeletons.add(skeleton(bare));
  });
  if (problems.length > before) return undefined;
  return {
    match: (facts, wide) => {
      const extension = rawExtension(facts);
      if (extension === undefined) return false;
      const matches = [exact.has(exactForm(extension)), folded.has(fold(extension))];
      return wide ? or([...matches, skeletons.has(skeleton(extension))]) : and(matches);
    },
    depth: 1,
    size: 1,
    uses: new Set(["extension"]),
  };
}

/** The extension as the name spells it; `facts.extension` is lowercased, so it cannot tell case variants apart. */
function rawExtension(facts: FileFacts): string | undefined {
  return facts.extension === undefined ? undefined : spelledExtension(nameSubject(facts));
}

type Scalar = string | number | boolean | null;

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/**
 * Every listed frontmatter key must hold the listed value. A listed key
 * names every frontmatter key that folds as it does, so no spelling escapes
 * a restriction; any of them holding the value is true. Values compare
 * typed: an absent key is false; a value of another type, or a key or text
 * that only looks the same (`looseFold`), is unknown.
 */
function propertySelector(value: unknown, where: string, problems: string[]): Selector | undefined {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    problems.push(`${where}: must be a non-empty mapping of frontmatter keys to values`);
    return undefined;
  }
  const wanted: { readonly key: string; readonly loose: string; readonly expected: Scalar }[] = [];
  const before = problems.length;
  for (const [key, expected] of Object.entries(value)) {
    if (!["string", "number", "boolean", "null"].includes(typeOf(expected))) {
      problems.push(`${at(where, key)}: must be a string, number, boolean or null`);
      continue;
    }
    // JSON, and so diff and the accepted state, writes .inf, -.inf and .nan alike as null.
    if (typeof expected === "number" && !Number.isFinite(expected)) {
      problems.push(`${at(where, key)}: must be a finite number`);
      continue;
    }
    wanted.push({ key: fold(key), loose: looseFold(key), expected: expected as Scalar });
  }
  if (problems.length > before) return undefined;
  return {
    match: (facts) => {
      const properties = facts.properties;
      if (properties === "unknown") return undefined;
      return and(
        wanted.map(({ key, loose, expected }): Tri =>
          or(
            [...properties].map(([actualKey, actual]): Tri => {
              if (fold(actualKey) === key) return sameValue(actual, expected);
              if (looseFold(actualKey) !== loose) return false;
              return sameValue(actual, expected) === false ? false : undefined;
            }),
          ),
        ),
      );
    },
    depth: 1,
    size: 1,
    uses: new Set(["property"]),
    properties: new Set(wanted.map(({ key }) => key)),
  };
}

/**
 * Text equal only as `looseFold` compares it is unknown, not true: a restriction then applies whether it names the value or, under
 * `not`, spares it, so neither spelling escapes and none loosens a rule.
 */
function sameValue(actual: unknown, expected: Scalar): Tri {
  if (typeOf(actual) !== typeOf(expected)) return undefined;
  if (actual === expected) return true;
  if (typeof actual !== "string" || typeof expected !== "string") return false;
  // `looseFold` orders a run of over 128 marks only in part, so such a value also compares in NFC.
  const composed = (text: string): string => text.replace(/[\uFE0E\uFE0F]/gu, "").normalize("NFC");
  return looseFold(actual) === looseFold(expected) || composed(actual) === composed(expected) ? undefined : false;
}

/**
 * Any listed tag, or a tag nested under one ("private" matches
 * "private/finance"); written with or without one "#", compared case-folded.
 * A tag that only looks the same (`looseFold`) is unknown.
 * An item the facts could never hold (one they would strip or split) is refused.
 */
function tagSelector(value: unknown, where: string, problems: string[]): Selector | undefined {
  const items = strings(value, where, problems);
  if (items === undefined) return undefined;
  const wanted = new Set<string>();
  const seen = new Set<string>();
  const before = problems.length;
  items.forEach((item, index) => {
    const bare = item.startsWith("#") ? item.slice(1) : item;
    if (!isTagBody(bare)) {
      problems.push(
        `${at(where, index)}: ${JSON.stringify(item)} must be one tag, like "private": letters, digits, "_", "-" and "/" after at most one "#"`,
      );
    }
    wanted.add(fold(bare));
    seen.add(looseFold(bare));
  });
  if (problems.length > before) return undefined;
  const under = (wants: ReadonlySet<string>): ((tag: string) => boolean) => {
    const parents = [...wants].map((want) => `${want}/`);
    return (tag) => wants.has(tag) || parents.some((parent) => tag.startsWith(parent));
  };
  const named = under(wanted);
  const nearly = under(seen);
  // The facts hold every form of the note's tag; the rule may hold another form of its own.
  const unusual = [...seen].some((tag) => !wanted.has(tag));
  return {
    match: (facts) => {
      const tags = facts.tags;
      if (tags === "unknown") return undefined;
      if ([...tags].some(named)) return true;
      return [...(facts.seenTags ?? [])].some((tag) => nearly(tag) || named(tag)) || (unusual && [...tags].some(nearly)) ? undefined : false;
    },
    depth: 1,
    size: 1,
    uses: new Set(["tag"]),
  };
}

/** True when git-crypt covers the path by attribute or the content is git-crypt ciphertext. */
function gitCryptSelector(value: unknown, where: string, problems: string[]): Selector | undefined {
  if (typeof value !== "boolean") {
    problems.push(`${where}: must be true or false`);
    return undefined;
  }
  return {
    match: (facts) => {
      const crypt = or([facts.gitCryptCovered, facts.encrypted]);
      return value ? crypt : not(crypt);
    },
    depth: 1,
    size: 1,
    uses: new Set(["gitCrypt"]),
  };
}
