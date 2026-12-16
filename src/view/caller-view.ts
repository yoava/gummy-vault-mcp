import type {
  Bounds,
  ListEntry,
  Outcome,
  RuleType,
  SearchHit,
  Vault,
  Verdict,
} from "../contracts.js";
import { decodeCursor, encodeCursor } from "./cursor.js";
import { beforeDeadline, LimitError, untilDeadline } from "./deadline.js";
import { fold } from "./fold.js";
import type { PathScope } from "./grants.js";
import { revisionOf } from "../write/revision.js";
import { comparePaths, parseFolder, parseRel, within } from "./path.js";

export const NOT_FOUND = "not found";
export const INVALID = "invalid arguments";

const DEFAULT_SEARCH_LIMIT = 50;
const MAX_SEARCH_LIMIT = 1000;
const MAX_QUERY_CHARS = 1000;
const SNIPPET_CHARS = 200;

/** What the audit record needs; `hidden` and `toHidden` are paths that must be hashed, never written. */
export interface Trail {
  readonly path?: string;
  readonly hidden?: string;
  /** A write's second path: a move's target or a delete's trash location. */
  readonly to?: string;
  readonly toHidden?: string;
  /** Bytes a write stored, in place of the response size. */
  readonly bytes?: number;
  readonly rule?: RuleType;
  readonly reason: string;
}

export type Handled<T> =
  | { readonly ok: true; readonly value: T; readonly trail: Trail }
  | {
      readonly ok: false;
      readonly outcome: Outcome;
      readonly message: string;
      readonly trail: Trail;
    };

export type ListValue = { entries: ListEntry[]; cursor?: string };
export type SearchValue = { hits: SearchHit[] };
export type ReadValue =
  | { kind: "text"; path: string; mediaType: string; text: string; revision: string }
  | { kind: "bytes"; path: string; mediaType: string; base64: string; revision: string };

export interface CallerViewOptions {
  readonly vault: Vault;
  readonly bounds: Bounds;
  /**
   * Path-only hint that a candidate may hold text, so search skips opening
   * binary files; defaults to every candidate.
   */
  readonly searchable?: (rel: string) => boolean;
}

/**
 * The caller view (R10, R11, R13-R15, R51): every output is derived only
 * from files that are servable and inside the caller's grant scope, and
 * every unavailable path answers the same "not found".
 */
export class CallerView {
  readonly #vault: Vault;
  readonly #bounds: Bounds;
  readonly #searchable: (rel: string) => boolean;

  constructor(options: CallerViewOptions) {
    this.#vault = options.vault;
    this.#bounds = options.bounds;
    this.#searchable = options.searchable ?? (() => true);
  }

  async list(
    scope: PathScope,
    args: { readonly path?: unknown; readonly cursor?: unknown },
    signal: AbortSignal,
  ): Promise<Handled<ListValue>> {
    const folder = parseFolder(args.path);
    if (folder === undefined) return unavailable({ reason: "invalid-path" });
    let after: string | undefined;
    if (args.cursor !== undefined) {
      after = decodeCursor(args.cursor, folder);
      if (after === undefined) return invalid({ reason: "invalid-cursor" });
    }
    const prefix = folder === "" ? "" : `${folder}/`;
    const entries = new Map<string, ListEntry>();
    // A visible entry at or before the cursor proves the folder exists.
    let seenEarlier = false;
    for await (const rel of untilDeadline(this.#vault.candidates(), signal)) {
      if (!rel.startsWith(prefix)) continue;
      const rest = rel.slice(prefix.length);
      const slash = rest.indexOf("/");
      const entry: ListEntry =
        slash === -1
          ? { path: rel, kind: "file" }
          : { path: prefix + rest.slice(0, slash), kind: "folder" };
      if (entries.has(entry.path)) continue;
      const earlier = after !== undefined && comparePaths(entry.path, after) <= 0;
      if (earlier && seenEarlier) continue;
      if (!scope.covers(rel)) continue;
      if (!(await this.#get(rel, signal)).servable) continue;
      if (earlier) seenEarlier = true;
      else entries.set(entry.path, entry);
    }
    if (folder !== "" && entries.size === 0 && !seenEarlier) {
      return unavailable({ hidden: folder, reason: "not-found" });
    }
    const sorted = [...entries.values()].sort((a, b) => comparePaths(a.path, b.path));
    const page = sorted.slice(0, this.#bounds.listEntries);
    const last = page.at(-1);
    const value: ListValue =
      sorted.length > page.length && last !== undefined
        ? { entries: page, cursor: encodeCursor(folder, last.path) }
        : { entries: page };
    return { ok: true, value, trail: folder === "" ? { reason: "ok" } : { path: folder, reason: "ok" } };
  }

  async search(
    scope: PathScope,
    args: { readonly query?: unknown; readonly path?: unknown; readonly limit?: unknown },
    signal: AbortSignal,
  ): Promise<Handled<SearchValue>> {
    const { query } = args;
    if (typeof query !== "string" || query === "" || query.length > MAX_QUERY_CHARS) {
      return invalid({ reason: "invalid-query" });
    }
    const limit = args.limit ?? DEFAULT_SEARCH_LIMIT;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) {
      return invalid({ reason: "invalid-limit" });
    }
    const folder = parseFolder(args.path);
    if (folder === undefined) return unavailable({ reason: "invalid-path" });

    const candidates: string[] = [];
    for await (const rel of untilDeadline(this.#vault.candidates(), signal)) {
      if (within(folder, rel) && scope.covers(rel) && this.#searchable(rel)) candidates.push(rel);
    }
    candidates.sort(comparePaths);

    const needle = fold(query);
    const hits: SearchHit[] = [];
    let anyServable = false;
    let files = 0;
    let bytes = 0;
    for (const rel of candidates) {
      // Work counts every file opened, denied ones included; a denied file's
      // size is not reported, so it counts toward searchFiles only.
      files++;
      if (files > this.#bounds.searchFiles) throw new LimitError("search");
      const verdict = await this.#get(rel, signal);
      if (!verdict.servable) continue;
      bytes += verdict.bytes.length;
      if (bytes > this.#bounds.searchBytes) throw new LimitError("search");
      anyServable = true;
      if (verdict.text === undefined) continue;
      collectHits(rel, verdict.text, needle, hits, limit);
      if (hits.length >= limit) break;
    }
    if (folder !== "" && !anyServable) return unavailable({ hidden: folder, reason: "not-found" });
    const trail: Trail = folder === "" ? { reason: "ok" } : { path: folder, reason: "ok" };
    return { ok: true, value: { hits }, trail };
  }

  async read(
    scope: PathScope,
    args: { readonly path?: unknown },
    signal: AbortSignal,
  ): Promise<Handled<ReadValue>> {
    const rel = parseRel(args.path);
    if (rel === undefined) return unavailable({ reason: "invalid-path" });
    if (!scope.covers(rel)) return unavailable({ hidden: rel, reason: "outside-grant" });
    const verdict = await this.#get(rel, signal);
    if (!verdict.servable) {
      return verdict.rule === "missing"
        ? unavailable({ hidden: rel, reason: "missing" })
        : unavailable({ hidden: rel, rule: verdict.rule, reason: "denied" });
    }
    const revision = revisionOf(verdict.bytes);
    const value: ReadValue =
      verdict.text === undefined
        ? {
            kind: "bytes",
            path: rel,
            mediaType: verdict.mediaType,
            base64: Buffer.from(verdict.bytes).toString("base64"),
            revision,
          }
        : { kind: "text", path: rel, mediaType: verdict.mediaType, text: verdict.text, revision };
    return { ok: true, value, trail: { path: rel, reason: "ok" } };
  }

  /** Opens through the vault with the file bound (R52) and the request deadline. */
  #get(rel: string, signal: AbortSignal): Promise<Verdict> {
    return beforeDeadline(this.#vault.get(rel, this.#bounds.fileBytes), signal);
  }
}

function collectHits(
  rel: string,
  text: string,
  needle: string,
  hits: SearchHit[],
  limit: number,
): void {
  const lines = text.split("\n");
  for (let index = 0; index < lines.length && hits.length < limit; index++) {
    const raw = lines[index] ?? "";
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (fold(line).includes(needle)) {
      hits.push({ path: rel, line: index + 1, snippet: snippet(line) });
    }
  }
}

/** The trimmed line, cut to SNIPPET_CHARS code points. */
function snippet(line: string): string {
  return Array.from(line.trim().slice(0, SNIPPET_CHARS * 2))
    .slice(0, SNIPPET_CHARS)
    .join("");
}

export function unavailable<T>(trail: Trail): Handled<T> {
  return { ok: false, outcome: "unavailable", message: NOT_FOUND, trail };
}

export function invalid<T>(trail: Trail): Handled<T> {
  return { ok: false, outcome: "invalid", message: INVALID, trail };
}
