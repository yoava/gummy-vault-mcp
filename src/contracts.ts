/**
 * Contracts shared by the release 0.1 components. Each slice implements one
 * side and tests against fakes of the other; change a contract only through
 * the integrator.
 */

/** Why a file is not servable; recorded in audit and dry-run counts, never shown to a caller. */
export type RuleType =
  | "outside-root"
  | "dot"
  | "not-included"
  | "excluded"
  | "type"
  | "special"
  | "git-crypt"
  | "frontmatter"
  | "tag"
  | "unparseable"
  | "too-large";

/** The fstat fields that identify one version of a file (ADR-003 cache), from the descriptor its bytes were read through. */
export interface FileStat {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

/** A file opened by the resolver: the bytes the policy judged are the bytes served (R4). */
export interface OpenedFile {
  /** Root-relative, "/"-separated, NFC, no "." or ".." or empty segment. */
  readonly rel: string;
  readonly bytes: Uint8Array;
  readonly stat: FileStat;
}

/** The only code that touches vault files (R1-R3); Linux only, fails closed elsewhere. */
export interface Resolver {
  /**
   * Opens `rel` beneath the root without following any symlink in any
   * component. Undefined when missing, outside the root, not a regular file,
   * nlink > 1, or larger than `maxBytes`.
   */
  open(rel: string, maxBytes: number): Promise<OpenedFile | undefined>;
  /** Root-relative paths of regular files; never follows a symlink; skips dot segments unless `includeDot(rel)`. */
  walk(includeDot: (rel: string) => boolean): AsyncIterable<string>;
}

export type Verdict =
  | {
      readonly servable: true;
      readonly rel: string;
      readonly mediaType: string;
      /** Set for text media types. */
      readonly text?: string;
      readonly bytes: Uint8Array;
      readonly stat: FileStat;
    }
  | { readonly servable: false; readonly rule: RuleType | "missing" };

/** Resolver plus deny policy (R3-R7, R9, R46): the only source of servable files. */
export interface Vault {
  /** Rules decidable from the path alone: dot, include, exclude, type, git-crypt attributes. */
  pathRule(rel: string): RuleType | undefined;
  /** Rules decidable from a folder path: outside-root, dot (R37). */
  folderRule(rel: string): RuleType | undefined;
  /** Opens the file and applies every rule to the opened bytes. */
  get(rel: string, maxBytes: number): Promise<Verdict>;
  /** Applies every rule to a file opened elsewhere, as `get` does to the file it opens. */
  judge(file: OpenedFile): Verdict;
  /** Paths that pass `pathRule`, sorted by path; content rules still apply in `get`. */
  candidates(): AsyncIterable<string>;
}

/** Verified caller (R27): issuer plus subject, and the token's email claim when it has one (R60). */
export interface Identity {
  readonly issuer: string;
  readonly subject: string;
  readonly email?: string;
}

export type ReadToolName = "list" | "search" | "read";
export type WriteToolName = "create" | "edit" | "move" | "delete";
export type ToolName = ReadToolName | WriteToolName;
/** An action a grant may list (R60); "*" allows every action. */
export type Permission = ToolName | "*";

/** Per-identity grant (R30, R60): names its identity by subject or by email; paths are gitignore-style globs. */
export type Grant = {
  readonly issuer: string;
  readonly tools: readonly Permission[];
  readonly paths: readonly string[];
} & (
  | { readonly subject: string; readonly email?: undefined }
  | { readonly email: string; readonly subject?: undefined }
);

export type Outcome =
  | "ok"
  | "unavailable"
  | "forbidden"
  | "unauthenticated"
  | "limit"
  | "invalid"
  | "conflict"
  | "error";

/** One audit line (R19, R20): no credential, raw argument or note content. */
export interface AuditRecord {
  readonly time: string;
  readonly identity?: string;
  /** "request": refused after sign-in, before any tool ran. */
  readonly event: ToolName | "auth" | "request" | "config" | "start";
  /** Root-relative path of a servable file. */
  readonly path?: string;
  /** HMAC of a denied path, in place of `path`. */
  readonly pathHash?: string;
  /** Second path of a write: a move's target, a delete's trash location. */
  readonly to?: string;
  /** HMAC of a refused write's second path, in place of `to`. */
  readonly toHash?: string;
  readonly rule?: RuleType;
  /** Ids of the access rules that decided a denial (ADR-003, AC-14); empty when no allow matched. */
  readonly rules?: readonly string[];
  readonly bytes: number;
  /** Media type of the file a create wrote (R65). */
  readonly mediaType?: string;
  readonly outcome: Outcome;
  /** One of a fixed list, e.g. "bad-signature", "no-grant", "over-limit". */
  readonly reason: string;
}

export interface Audit {
  /** Resolves once the line is written; rejects on any failure (then no result is returned). */
  append(record: AuditRecord): Promise<void>;
  /** HMAC-SHA256 of root id and rel with the installation key, hex. */
  hashPath(rel: string): string;
  /** True once an append has failed; the log then refuses every later record. */
  readonly failed: boolean;
}

/** R52; every value configurable. */
export interface Bounds {
  readonly requestBytes: number;
  readonly fileBytes: number;
  /** Largest file `create` writes from bytes, decoded (R65); `fileBytes` caps it too. */
  readonly uploadBytes: number;
  readonly responseBytes: number;
  readonly searchFiles: number;
  readonly searchBytes: number;
  readonly listEntries: number;
  readonly timeMs: number;
}

export interface Config {
  /** Absolute, realpath'd once at start. */
  readonly root: string;
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  /** Lowercase extension without dot -> media type; anything else is denied (R3). */
  readonly types: Readonly<Record<string, string>>;
  /** Extensions `create` may write from bytes (R65), narrowing the built-in upload allowlist; absent: every allowlisted one in `types`. */
  readonly uploadTypes?: readonly string[];
  /** Deny a note whose frontmatter `property` holds one of `values` (R7). */
  readonly frontmatter: readonly {
    readonly property: string;
    readonly values: readonly string[];
  }[];
  /** Deny a note carrying one of these tags, without "#" (R7). */
  readonly tags: readonly string[];
  readonly bounds: Bounds;
  readonly audit: { readonly file: string; readonly keyFile: string };
  readonly http: {
    readonly socket?: string;
    readonly socketMode: number;
    /** The group the socket must get, a name or a gid as written; required when `socketMode` grants the group a bit (W93). */
    readonly socketGroup?: string | number;
    /** `socketGroup` as a gid, resolved when the configuration is loaded for a start; never read from the file. */
    readonly socketGid?: number;
    readonly host?: string;
    readonly port?: number;
    readonly allowNonLoopback: boolean;
    readonly origins: readonly string[];
    /** URL paths that serve MCP, each exact; default `/mcp`. */
    readonly paths: readonly string[];
  };
  readonly cloudflare: {
    /** e.g. https://example.cloudflareaccess.com */
    readonly teamDomain: string;
    readonly audience: string;
  };
  /** Compiled access rules (ADR-003); converted from `grants` when the file uses the 0.1 format (R30). */
  readonly access: AccessRules;
  /** The plain rules `access` was compiled from, compared by `diff` and `ack` (R64). */
  readonly accessSource: RulesDocument;
  /** The 0.1 grants as written, present only when the file used them; read by migrate-config alone. */
  readonly legacyGrants?: readonly Grant[];
  /** Load warnings: a converted 0.1 file, a caller matching several entries of one limit (ADR-003). */
  readonly warnings: readonly string[];
  /** A rule uses a gitCrypt selector, so start must require the coverage probe (R9). */
  readonly usesGitCrypt: boolean;
  /** Absolute folder outside `root` keeping the last accepted configuration (R64). */
  readonly stateDir?: string;
  /** The `diff` hash that accepts a widening change (R64). */
  readonly ack?: string;
  /** Offer the write tools (R33); false by default. */
  readonly writes: boolean;
}

/** A configured principal (ADR-003): an issuer and exactly one of email or subject. */
export type PrincipalSpec =
  | { readonly issuer: string; readonly email: string; readonly subject?: undefined }
  | { readonly issuer: string; readonly subject: string; readonly email?: undefined };

/** A configured rule: an id, a selector (inline or a name), and one effect mapping principal or role ids to actions. */
export interface RuleSpec {
  readonly id: string;
  readonly files: unknown;
  readonly allow?: Readonly<Record<PrincipalRef, readonly string[]>>;
  readonly limit?: Readonly<Record<PrincipalRef, readonly string[]>>;
  readonly deny?: Readonly<Record<PrincipalRef, readonly string[]>>;
}

/** The access rules of a configuration as plain data, absent roles and selectors empty (ADR-003). */
export interface RulesDocument {
  readonly principals: Readonly<Record<string, PrincipalSpec>>;
  readonly roles: Readonly<Record<string, readonly PrincipalRef[]>>;
  readonly selectors: Readonly<Record<string, unknown>>;
  readonly rules: readonly RuleSpec[];
}

export interface ListEntry {
  readonly path: string;
  readonly kind: "file" | "folder";
}

export interface SearchHit {
  readonly path: string;
  readonly line: number;
  readonly snippet: string;
}

export type ToolResult<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly bytes: number;
      /** A write that committed but whose audit record could not be written (ADR-002). */
      readonly auditFailed?: true;
    }
  | { readonly ok: false; readonly outcome: Outcome; readonly message: string };

/** Caller view (R10-R15, R30, R51, R52): what the MCP layer calls, after authentication. */
export interface Tools {
  list(
    caller: Identity,
    args: { readonly path?: string; readonly cursor?: string },
  ): Promise<ToolResult<{ entries: ListEntry[]; cursor?: string }>>;
  search(
    caller: Identity,
    args: { readonly query: string; readonly path?: string; readonly limit?: number },
  ): Promise<ToolResult<{ hits: SearchHit[] }>>;
  read(
    caller: Identity,
    args: { readonly path: string },
  ): Promise<
    ToolResult<
      | { kind: "text"; path: string; mediaType: string; text: string; revision: string }
      | { kind: "bytes"; path: string; mediaType: string; base64: string; revision: string }
    >
  >;
  /** Present only when writes are enabled (R33). */
  readonly writes?: WriteTools;
  /** Audits a call the MCP layer refused for invalid arguments (R19); rejects when the record cannot be written. */
  invalid(caller: Identity, tool: ToolName): Promise<void>;
}

/** What a write returns: the path, the new revision of a written file, a move's target, a delete's trash path. */
export interface WriteValue {
  readonly path: string;
  readonly revision?: string;
  readonly to?: string;
  readonly trash?: string;
  /** The change was made, but removing a temporary name or syncing afterwards failed (ADR-002). */
  readonly cleanupFailed?: true;
}

/** Edit arguments: the revision read, and exactly one of content, old with new, or append (R35, R36, R57). */
export interface EditArgs {
  readonly path: string;
  readonly revision: string;
  readonly content?: string;
  readonly old?: string;
  readonly new?: string;
  readonly append?: string;
}

/** Write tools (R33-R38, R57-R60); a revision is the SHA-256 hex of a file's bytes. */
/** Create arguments: exactly one of `content` (text) or `bytes` (standard base64, R65). */
export interface CreateArgs {
  readonly path: string;
  readonly content?: string;
  readonly bytes?: string;
}

export interface WriteTools {
  create(caller: Identity, args: CreateArgs): Promise<ToolResult<WriteValue>>;
  edit(caller: Identity, args: EditArgs): Promise<ToolResult<WriteValue>>;
  move(caller: Identity, args: { readonly path: string; readonly to: string }): Promise<ToolResult<WriteValue>>;
  delete(caller: Identity, args: { readonly path: string }): Promise<ToolResult<WriteValue>>;
  /** Refuses and records every write not yet begun, so a stop waits for one write, not a queue. */
  stop(): void;
}

/** A fact about one file (ADR-003): true, false, or undefined when it cannot be evaluated. */
export type Tri = boolean | undefined;

/**
 * What access rules may test about one file or folder (ADR-003, R62).
 * `path` is vault-relative, "/"-separated, NFC-normalized, never with a
 * leading "/". Content facts are "unknown" when the content could not be
 * evaluated (unparseable frontmatter, duplicate key, size bound) and empty
 * when known to be absent (no frontmatter, not Markdown, a folder).
 */
export interface FileFacts {
  readonly path: string;
  readonly kind: "file" | "folder";
  /** Lowercase extension without the dot; undefined for none or a folder. */
  readonly extension: string | undefined;
  /** Frontmatter keys to parsed YAML values (typed: true is not "true"). */
  readonly properties: ReadonlyMap<string, unknown> | "unknown";
  /** Frontmatter `tags` and inline #tags, without "#", case-folded. */
  readonly tags: ReadonlySet<string> | "unknown";
  /**
   * Other forms in which a reader may see the tags, as `looseFold` gives
   * them, and parts of tags cut at an invisible character: a restriction
   * naming one matches as unknown. Absent when there are none.
   */
  readonly seenTags?: ReadonlySet<string>;
  /** A filter=git-crypt or filter=git-crypt-<key> attribute covers the path. */
  readonly gitCryptCovered: Tri;
  /** The content starts with the git-crypt header (ciphertext on disk). */
  readonly encrypted: Tri;
}

/** Who a rule may name: a principal or role id from the configuration. */
export type PrincipalRef = string;

/** One decision with the ids of the rules that decided it (G9). */
export interface AccessDecision {
  readonly allowed: boolean;
  /** Matching allows that granted the action, or the restrictions that removed it. */
  readonly rules: readonly string[];
  /** Why a denial happened; undefined when allowed. */
  readonly reason?: "builtin" | "no-allow" | "limit" | "deny";
}

/** Evaluates access rules for an identity (ADR-003). Pure: no I/O. */
export interface AccessRules {
  /** Whether any allow names the identity (the 403 check, R30); a caller no allow names can do nothing. */
  known(caller: Identity): boolean;
  /** Whether any allow grants the identity this action on some file; when none does, the tool is forbidden outright (R30). */
  grantsAction(caller: Identity, action: ToolName): boolean;
  /** A rule's selector reads content facts (property, tag, gitCrypt), so path facts alone cannot refuse through a limit or deny. */
  readonly needsContent: boolean;
  /** Case-folded frontmatter keys some rule's property selector reads; `explain` shows their values (R64). */
  readonly propertyKeys: ReadonlySet<string>;
  decide(caller: Identity, action: ToolName, facts: FileFacts): AccessDecision;
  /**
   * The denial by the limits and denies whose selectors read no content
   * facts, or undefined when none removes the action: such a denial holds
   * whatever the content (ADR-003 step 2).
   */
  pathVeto(caller: Identity, action: ToolName, facts: FileFacts): AccessDecision | undefined;
  /** Ids of the limits and denies matching these facts (R63: a write may not shed one). */
  restrictions(facts: FileFacts): readonly string[];
}
