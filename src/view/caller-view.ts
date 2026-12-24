import type {
  AccessDecision,
  Bounds,
  FileFacts,
  Identity,
  ListEntry,
  Outcome,
  RuleType,
  SearchHit,
  ToolName,
  Tri,
  Vault,
  Verdict,
} from "../contracts.js";
import { isCiphertext, type FileAccess, type Judged } from "./access.js";
import { decodeCursor, encodeCursor } from "./cursor.js";
import { beforeDeadline, LimitError, Pace, untilDeadline } from "./deadline.js";
import { fold } from "./fold.js";
import { collectHits, nameMatcher } from "./match.js";
import { InOrder } from "./ahead.js";
import { FACTS_BATCH, HeldBatch } from "./held.js";
import { revisionOf } from "../write/revision.js";
import { segmentsOf } from "../resolver/resolver.js";
import { comparePaths, parseFolder, parseRel, within } from "./path.js";

export const NOT_FOUND = "not found";
export const INVALID = "invalid arguments";

const DEFAULT_SEARCH_LIMIT = 50;
const MAX_SEARCH_LIMIT = 1000;
const MAX_QUERY_CHARS = 1000;

/** What the audit record needs; `hidden` and `toHidden` are paths that must be hashed, never written. */
export interface Trail {
  readonly path?: string;
  readonly hidden?: string;
  /** A write's second path: a move's target or a delete's trash location. */
  readonly to?: string;
  readonly toHidden?: string;
  /** Bytes a write stored, in place of the response size. */
  readonly bytes?: number;
  /** Media type of the file a create wrote. */
  readonly mediaType?: string;
  readonly rule?: RuleType;
  /** Ids of the access rules that decided a denial (AC-14). */
  readonly rules?: readonly string[];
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

type Servable = Extract<Verdict, { servable: true }>;

export interface CallerViewOptions {
  readonly vault: Vault;
  readonly bounds: Bounds;
  readonly access: FileAccess;
  /**
   * Path-only hint that a candidate may hold text, so search skips opening
   * binary files; defaults to every candidate.
   */
  readonly searchable?: (rel: string) => boolean;
}

/**
 * The caller view (R10, R11, R13-R15, R51, R56): every output is derived
 * only from servable files the access rules let the caller see, and every
 * unavailable path answers the same "not found". A file the caller may not
 * list adds nothing to entries, counts, limits, cursors or errors.
 */
export class CallerView {
  readonly #vault: Vault;
  readonly #bounds: Bounds;
  readonly #access: FileAccess;
  readonly #searchable: (rel: string) => boolean;

  constructor(options: CallerViewOptions) {
    this.#vault = options.vault;
    this.#bounds = options.bounds;
    this.#access = options.access;
    this.#searchable = options.searchable ?? (() => true);
  }

  /** Entries of a folder the caller may list (G10); a folder shows only with a listable descendant (R13). */
  async list(
    caller: Identity,
    args: { readonly path?: unknown; readonly cursor?: unknown },
    signal: AbortSignal,
  ): Promise<Handled<ListValue>> {
    const folder = folderOf(args.path);
    if (folder === undefined) return unavailable({ reason: "invalid-path" });
    let after: string | undefined;
    if (args.cursor !== undefined) {
      after = decodeCursor(args.cursor, folder);
      if (after === undefined) return invalid({ reason: "invalid-cursor" });
    }
    const prefix = folder === "" ? "" : `${folder}/`;
    const entries = new Map<string, ListEntry>();
    // A visible entry at or before the cursor proves the folder exists.
    const seen = { earlier: false };
    const show = (entry: ListEntry, earlier: boolean): void => {
      if (earlier) seen.earlier = true;
      else entries.set(entry.path, entry);
    };
    // A folder entry needs one listable descendant (R13): its files are
    // opened `quota` at a time, doubled each facts call it stays unlisted
    // in, and the rest wait as paths until then.
    type Folder = { readonly earlier: boolean; quota: number; inFlight: number; waiting: string[] };
    const folders = new Map<string, Folder>();
    type Claim = { readonly entry: ListEntry; readonly earlier: boolean; readonly state: Folder | undefined };
    const batch = new HeldBatch<Claim & { readonly file: Servable }>(async (items) => {
      const facts = await beforeDeadline(this.#access.opened(items.map(({ file }) => file)), signal);
      const pace = new Pace(signal);
      for (const [i, { entry, earlier }] of items.entries()) {
        if (pace.due) await pace.turn();
        const fileFacts = facts[i];
        if (fileFacts !== undefined && this.#access.decide(caller, "list", fileFacts).allowed) show(entry, earlier);
      }
      const judged = new Set<Folder>();
      for (const { entry, state } of items) {
        if (state === undefined) continue;
        state.inFlight -= 1;
        if (!judged.has(state) && !entries.has(entry.path)) state.quota *= 2;
        judged.add(state);
      }
    });
    // Opened OPEN_CONCURRENCY at a time, settled in walk order.
    const opens = new InOrder<Claim & { readonly judged: Judged; readonly verdict: Verdict }>();
    const settle = async (): Promise<void> => {
      const { verdict, judged, ...claim } = await opens.next();
      if (!verdict.servable) {
        if (claim.state !== undefined) claim.state.inFlight -= 1;
      } else if (judged.final) {
        if (claim.state !== undefined) claim.state.inFlight -= 1;
        show(claim.entry, claim.earlier);
      } else {
        await batch.add({ ...claim, file: verdict });
      }
    };
    const drain = async (): Promise<void> => {
      while (opens.size > 0) await settle();
      await batch.flush();
    };
    const visit = async (rel: string): Promise<void> => {
      const rest = rel.slice(prefix.length);
      const slash = rest.indexOf("/");
      const entry: ListEntry =
        slash === -1
          ? { path: rel, kind: "file" }
          : { path: prefix + rest.slice(0, slash), kind: "folder" };
      if (entries.has(entry.path)) return;
      const earlier = after !== undefined && comparePaths(entry.path, after) <= 0;
      if (earlier && seen.earlier) return;
      const judged = this.#access.byPath(caller, "list", rel);
      if (judged.final && !judged.decision.allowed) return;
      let state = folders.get(entry.path);
      if (entry.kind === "folder" && state === undefined) {
        state = { earlier, quota: 1, inFlight: 0, waiting: [] };
        folders.set(entry.path, state);
      }
      if (state !== undefined && state.inFlight >= state.quota) {
        state.waiting.push(rel);
        return;
      }
      if (state !== undefined) state.inFlight += 1;
      opens.add(this.#get(rel, signal).then((verdict) => ({ entry, earlier, state, judged, verdict })));
      if (opens.full) await settle();
    };
    for await (const rel of untilDeadline(this.#vault.candidates(), signal)) {
      if (rel.startsWith(prefix)) await visit(rel);
    }
    await drain();
    // Rounds over the folders still unlisted, each ending in one facts call.
    while (folders.size > 0) {
      for (const [path, state] of folders) {
        if (entries.has(path) || (state.earlier && seen.earlier) || state.waiting.length === 0) {
          folders.delete(path);
          continue;
        }
        for (const rel of state.waiting.splice(0, state.quota - state.inFlight)) await visit(rel);
      }
      await drain();
    }
    if (folder !== "" && entries.size === 0 && !seen.earlier) {
      return unavailable({ hidden: folder, reason: "not-found" });
    }
    const sorted = [...entries.values()].sort((a, b) => comparePaths(a.path, b.path));
    // A page over the response bound is halved until it fits, so its cursor still reaches the rest.
    let count = Math.min(sorted.length, this.#bounds.listEntries);
    let value = pageOf(folder, sorted, count);
    while (count > 1 && serializedBytes(value) > this.#bounds.responseBytes) {
      count = Math.floor(count / 2);
      value = pageOf(folder, sorted, count);
    }
    return { ok: true, value, trail: folder === "" ? { reason: "ok" } : { path: folder, reason: "ok" } };
  }

  /**
   * Search over the files the caller may search and list (G10): a content
   * hit or snippet also needs read and a text file, and any other file
   * (no read, ciphertext, or not text) is found by name only (R56). Only
   * those files count toward the search bounds, each with every byte read;
   * a folder no such file is in is not found.
   */
  async search(
    caller: Identity,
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
    const folder = folderOf(args.path);
    if (folder === undefined) return unavailable({ reason: "invalid-path" });

    const needle = fold(query);
    const nameMatches = nameMatcher(needle);
    // A file that cannot hold text is still found by name (R56), so only one whose name matches is opened.
    const rels: string[] = [];
    for await (const rel of untilDeadline(this.#vault.candidates(), signal)) {
      if (within(folder, rel) && (this.#searchable(rel) || nameMatches(rel))) rels.push(rel);
    }
    rels.sort(comparePaths);

    const hits: SearchHit[] = [];
    const pace = new Pace(signal);
    // Updated by the batch's callback, which TypeScript does not follow.
    const seen = { visible: false, files: 0, bytes: 0 };
    // Coverage of every file whose decision may need content facts, probed
    // once per chunk and reused by each facts call of this request.
    const covered = new Map<string, Tri>();
    // Files are settled in path order, those needing content facts in batches.
    const batch = new HeldBatch<{ readonly rel: string; readonly judged: Judgments; readonly file: Servable }>(
      async (items) => {
        const open = items.filter(({ judged }) => !allFinal(judged));
        const facts =
          open.length === 0 ? [] : await beforeDeadline(this.#access.opened(open.map(({ file }) => file), covered), signal);
        const factsOf = new Map(open.map((item, i) => [item, facts[i]]));
        for (const item of items) {
          if (hits.length >= limit) return;
          if (pace.due) await pace.turn();
          const { rel, file } = item;
          const allowed = this.#decideAll(caller, item.judged, factsOf.get(item));
          if (!allowed.search || !allowed.list) continue;
          seen.visible = true;
          seen.files++;
          if (seen.files > this.#bounds.searchFiles) throw new LimitError("search");
          // Every byte read counts, a file found only by name too.
          seen.bytes += file.bytes.length;
          if (seen.bytes > this.#bounds.searchBytes) throw new LimitError("search");
          // Content is searched only in text the caller may read; any other file is found by name.
          if (allowed.read && file.text !== undefined && !isCiphertext(file.bytes)) {
            collectHits(rel, file.text, needle, hits, limit);
          } else if (nameMatches(rel)) {
            hits.push({ path: rel, line: 0, snippet: "" });
          }
        }
      },
    );
    // Candidates are judged by path and probed in chunks that double from
    // FACTS_BATCH, so a search that reaches its limit early skips the rest
    // and a full scan still makes only a few probes.
    for (let start = 0, size = FACTS_BATCH; start < rels.length && hits.length < limit; start += size, size *= 2) {
      const chunk: { readonly rel: string; readonly judged: Judgments }[] = [];
      for (const rel of rels.slice(start, start + size)) {
        if (pace.due) await pace.turn();
        const judged = {
          search: this.#access.byPath(caller, "search", rel),
          list: this.#access.byPath(caller, "list", rel),
          read: this.#access.byPath(caller, "read", rel),
        };
        if ([judged.search, judged.list].some(({ final, decision }) => final && !decision.allowed)) continue;
        chunk.push({ rel, judged });
      }
      const undecided = chunk.filter(({ judged }) => !allFinal(judged)).map(({ rel }) => rel);
      for (const [rel, tri] of await beforeDeadline(this.#access.coverage(undecided), signal)) covered.set(rel, tri);
      // Opened OPEN_CONCURRENCY at a time, settled in path order.
      const opens = new InOrder<{ readonly rel: string; readonly judged: Judgments; readonly verdict: Verdict }>();
      const settle = async (): Promise<void> => {
        const { rel, judged, verdict } = await opens.next();
        if (verdict.servable) await batch.add({ rel, judged, file: verdict }, !allFinal(judged));
      };
      for (const { rel, judged } of chunk) {
        if (hits.length >= limit) break;
        opens.add(this.#get(rel, signal).then((verdict) => ({ rel, judged, verdict })));
        if (opens.full) await settle();
      }
      while (opens.size > 0 && hits.length < limit) await settle();
    }
    await batch.flush();
    if (folder !== "" && !seen.visible) return unavailable({ hidden: folder, reason: "not-found" });
    const trail: Trail = folder === "" ? { reason: "ok" } : { path: folder, reason: "ok" };
    return { ok: true, value: { hits }, trail };
  }

  /** A file's content for a caller with read on it (G10); ciphertext is never served (R6). */
  async read(
    caller: Identity,
    args: { readonly path?: unknown },
    signal: AbortSignal,
  ): Promise<Handled<ReadValue>> {
    const rel = parseRel(args.path);
    if (rel === undefined) return unavailable({ reason: "invalid-path" });
    // The built-in restrictions decide first (ADR-003 step 1), so the audit names them, not a rule.
    const builtin = this.#vault.pathRule(rel);
    if (builtin !== undefined) return unavailable({ hidden: rel, rule: builtin, reason: "denied" });
    const judged = this.#access.byPath(caller, "read", rel);
    if (judged.final && !judged.decision.allowed) return refusedBy(rel, judged.decision);
    const verdict = await this.#get(rel, signal);
    if (!verdict.servable) {
      return verdict.rule === "missing"
        ? unavailable({ hidden: rel, reason: "missing" })
        : unavailable({ hidden: rel, rule: verdict.rule, reason: "denied" });
    }
    if (isCiphertext(verdict.bytes)) return unavailable({ hidden: rel, rule: "git-crypt", reason: "denied" });
    if (!judged.final) {
      const [facts] = await beforeDeadline(this.#access.opened([verdict]), signal);
      const decision = facts === undefined ? judged.decision : this.#access.decide(caller, "read", facts);
      if (!decision.allowed) return refusedBy(rel, decision);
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

  /** Settles each search action for an opened file: from the path decision when final, else from its facts. */
  #decideAll(caller: Identity, judged: Judgments, facts: FileFacts | undefined): Readonly<Record<SearchAction, boolean>> {
    const decide = (action: SearchAction): boolean =>
      judged[action].final
        ? judged[action].decision.allowed
        : facts !== undefined && this.#access.decide(caller, action, facts).allowed;
    return { search: decide("search"), list: decide("list"), read: decide("read") };
  }

  /** Opens through the vault with the file bound (R52) and the request deadline. */
  #get(rel: string, signal: AbortSignal): Promise<Verdict> {
    return beforeDeadline(this.#vault.get(rel, this.#bounds.fileBytes), signal);
  }
}

type SearchAction = Extract<ToolName, "search" | "list" | "read">;
type Judgments = Readonly<Record<SearchAction, Judged>>;
const SEARCH_ACTIONS: readonly SearchAction[] = ["search", "list", "read"];

/** True when no search action's decision could change with content facts. */
function allFinal(judged: Judgments): boolean {
  return SEARCH_ACTIONS.every((action) => judged[action].final);
}

/** The not-found answer to an access-rule denial, audited with the deciding rule ids (AC-14). */
export function refusedBy<T>(rel: string, decision: AccessDecision): Handled<T> {
  return unavailable({ hidden: rel, rules: decision.rules, reason: decision.reason ?? "denied" });
}

/** A list or search folder: the root (""), or a path every segment of which the resolver could open (R2); undefined otherwise, before any walk. */
function folderOf(input: unknown): string | undefined {
  const folder = parseFolder(input);
  return folder === "" || (folder !== undefined && segmentsOf(folder) !== undefined) ? folder : undefined;
}

/** The first `count` of a folder's entries, with a cursor when more follow. */
function pageOf(folder: string, sorted: readonly ListEntry[], count: number): ListValue {
  const entries = sorted.slice(0, count);
  const last = entries.at(-1);
  return sorted.length > count && last !== undefined ? { entries, cursor: encodeCursor(folder, last.path) } : { entries };
}

/** The size `bounds.responseBytes` limits: a value as JSON, in UTF-8 bytes. */
export function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export function unavailable<T>(trail: Trail): Handled<T> {
  return { ok: false, outcome: "unavailable", message: NOT_FOUND, trail };
}

export function invalid<T>(trail: Trail): Handled<T> {
  return { ok: false, outcome: "invalid", message: INVALID, trail };
}
