import type { AccessDecision, AccessRules, FileFacts, FileStat, Identity, ToolName, Tri } from "../contracts.js";
import { contentFacts, pathFacts, type Coverage, type FactsEntry, type FactsResult } from "../policy/facts.js";

/** Where content facts and git-crypt coverage come from: the FactStore, or a test fake. */
export interface FactsSource {
  /** `known`: coverage already probed in the same request, reused for the paths it holds. */
  facts(entries: readonly FactsEntry[], known?: ReadonlyMap<string, Tri>): Promise<FactsResult>;
  coverage(rels: readonly string[]): Promise<Coverage>;
}

/** A servable file as the vault opened it: bytes and stat from one descriptor. */
export interface Opened {
  readonly rel: string;
  readonly mediaType: string;
  readonly bytes: Uint8Array;
  readonly stat: FileStat;
}

/** A decision and whether content facts could still change it. */
export interface Judged {
  readonly decision: AccessDecision;
  readonly final: boolean;
}

export interface FileAccessOptions {
  readonly rules: AccessRules;
  /** Needed only when a rule reads content (`rules.needsContent`). */
  readonly source?: FactsSource;
  /** Notes larger than this have unknown properties and tags; the FactStore's own bound. */
  readonly maxContentBytes: number;
  /** Compute content facts and coverage even when no rule reads them, so `explain` can show each one; needs `source`. */
  readonly allFacts?: boolean;
}

const MARKDOWN = "text/markdown";
const UNKNOWN = {
  properties: "unknown",
  tags: "unknown",
  maybeTags: new Set<string>(),
  gitCryptCovered: undefined,
  encrypted: undefined,
} as const;

/** True when the bytes start with the git-crypt header: ciphertext on disk, never served, searched or edited (R6). */
export function isCiphertext(bytes: Uint8Array): boolean {
  return contentFacts(bytes, false, 0).encrypted === true;
}

/**
 * A caller's access to vault files through the access rules (ADR-003 steps
 * 2 to 5). Step 1, the built-in restrictions, stays with the vault and the
 * views. Facts come from the path alone where that settles the decision;
 * otherwise from the bytes the vault opened, with content facts cached by
 * the FactStore and git-crypt coverage probed in one batch per call.
 */
export class FileAccess {
  readonly #rules: AccessRules;
  readonly #source: FactsSource | undefined;
  readonly #maxContentBytes: number;
  /** Content facts are computed: a rule reads them, or every fact was asked for. */
  readonly #content: boolean;

  constructor(options: FileAccessOptions) {
    this.#rules = options.rules;
    this.#source = options.source;
    this.#maxContentBytes = options.maxContentBytes;
    this.#content = this.#rules.needsContent || options.allFacts === true;
    if (this.#content && this.#source === undefined) throw new Error("content facts are needed: a facts source is required");
  }

  get rules(): AccessRules {
    return this.#rules;
  }

  /** Path facts with every content fact unknown, so a restriction reading content matches (fail closed). */
  pathOnly(rel: string, kind: "file" | "folder" = "file"): FileFacts {
    return { ...pathFacts(rel, kind), ...UNKNOWN };
  }

  /**
   * The decision from path facts alone. It is final when allowed (unknown
   * facts already matched every restriction), when no allow matched (allows
   * read only the path), when no rule reads content, or when restrictions
   * that read no content veto it whatever the content; the denial then
   * names only those.
   */
  byPath(caller: Identity, action: ToolName, rel: string, kind: "file" | "folder" = "file"): Judged {
    const facts = this.pathOnly(rel, kind);
    const decision = this.#rules.decide(caller, action, facts);
    if (!this.#rules.needsContent || decision.allowed || decision.reason === "no-allow") return { decision, final: true };
    const veto = this.#rules.pathVeto(caller, action, facts);
    return veto === undefined ? { decision, final: false } : { decision: veto, final: true };
  }

  decide(caller: Identity, action: ToolName, facts: FileFacts): AccessDecision {
    return this.#rules.decide(caller, action, facts);
  }

  restrictions(facts: FileFacts): readonly string[] {
    return this.#rules.restrictions(facts);
  }

  /**
   * Facts of opened files, in order, from one facts call; content is parsed
   * only when a rule reads it, and the cache answers when the stat is
   * unchanged. `covered`, from `coverage` earlier in the request, spares a
   * second probe.
   */
  async opened(files: readonly Opened[], covered?: ReadonlyMap<string, Tri>): Promise<readonly FileFacts[]> {
    const source = this.#needed();
    if (source === undefined || files.length === 0) return files.map((file) => this.pathOnly(file.rel));
    const { facts } = await source.facts(
      files.map((file) => ({
        kind: "file" as const,
        rel: file.rel,
        stat: file.stat,
        markdown: file.mediaType === MARKDOWN,
        read: () => Promise.resolve(file.bytes),
      })),
      covered,
    );
    return facts;
  }

  /** Facts of folders: known-empty content, coverage probed in one batch. */
  async folders(rels: readonly string[]): Promise<readonly FileFacts[]> {
    const source = this.#needed();
    if (source === undefined || rels.length === 0) return rels.map((rel) => this.pathOnly(rel, "folder"));
    const { facts } = await source.facts(rels.map((rel) => ({ kind: "folder" as const, rel })));
    return facts;
  }

  /** git-crypt coverage of each path in one probe; it also warms the cache for later calls of the same request. */
  async coverage(rels: readonly string[]): Promise<ReadonlyMap<string, Tri>> {
    const source = this.#needed();
    if (source === undefined || rels.length === 0) return new Map();
    return (await source.coverage(rels)).covered;
  }

  /**
   * Facts of bytes that need not be on disk (a write's before and after),
   * synchronous so a writer callback can use it; `covered` comes from
   * `coverage` beforehand.
   */
  ofBytes(rel: string, mediaType: string | undefined, bytes: Uint8Array, covered: Tri): FileFacts {
    if (!this.#content) return this.pathOnly(rel);
    const content = contentFacts(bytes, mediaType === MARKDOWN, this.#maxContentBytes);
    return { ...pathFacts(rel, "file"), ...content, gitCryptCovered: covered };
  }

  /** A file's facts at another path (a move's target): its content facts, with the path facts and coverage of `to`. */
  moved(facts: FileFacts, to: string, covered: Tri): FileFacts {
    if (!this.#content) return this.pathOnly(to);
    return { ...facts, ...pathFacts(to, "file"), gitCryptCovered: covered };
  }

  #needed(): FactsSource | undefined {
    return this.#content ? this.#source : undefined;
  }
}
