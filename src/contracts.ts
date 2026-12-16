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

/** A file opened by the resolver: the bytes the policy judged are the bytes served (R4). */
export interface OpenedFile {
  /** Root-relative, "/"-separated, NFC, no "." or ".." or empty segment. */
  readonly rel: string;
  readonly bytes: Uint8Array;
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
    }
  | { readonly servable: false; readonly rule: RuleType | "missing" };

/** Resolver plus deny policy (R3-R7, R9, R46): the only source of servable files. */
export interface Vault {
  /** Rules decidable from the path alone: dot, include, exclude, type, git-crypt attributes. */
  pathRule(rel: string): RuleType | undefined;
  /** Opens the file and applies every rule to the opened bytes. */
  get(rel: string, maxBytes: number): Promise<Verdict>;
  /** Paths that pass `pathRule`, sorted by path; content rules still apply in `get`. */
  candidates(): AsyncIterable<string>;
}

/** Verified caller (R27): issuer plus subject. */
export interface Identity {
  readonly issuer: string;
  readonly subject: string;
}

export type ToolName = "list" | "search" | "read";

/** Per-identity grant (R30); paths are gitignore-style globs. */
export interface Grant {
  readonly issuer: string;
  readonly subject: string;
  readonly tools: readonly ToolName[];
  readonly paths: readonly string[];
}

export type Outcome =
  | "ok"
  | "unavailable"
  | "forbidden"
  | "unauthenticated"
  | "limit"
  | "invalid"
  | "error";

/** One audit line (R19, R20): no credential, raw argument or note content. */
export interface AuditRecord {
  readonly time: string;
  readonly identity?: string;
  readonly event: ToolName | "auth" | "config" | "start";
  /** Root-relative path of a servable file. */
  readonly path?: string;
  /** HMAC of a denied path, in place of `path`. */
  readonly pathHash?: string;
  readonly rule?: RuleType;
  readonly bytes: number;
  readonly outcome: Outcome;
  /** One of a fixed list, e.g. "bad-signature", "no-grant", "over-limit". */
  readonly reason: string;
}

export interface Audit {
  /** Resolves once the line is written; rejects on any failure (then no result is returned). */
  append(record: AuditRecord): Promise<void>;
  /** HMAC-SHA256 of root id and rel with the installation key, hex. */
  hashPath(rel: string): string;
}

/** R52; every value configurable. */
export interface Bounds {
  readonly requestBytes: number;
  readonly fileBytes: number;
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
    readonly host?: string;
    readonly port?: number;
    readonly allowNonLoopback: boolean;
    readonly origins: readonly string[];
  };
  readonly cloudflare: {
    /** e.g. https://example.cloudflareaccess.com */
    readonly teamDomain: string;
    readonly audience: string;
  };
  readonly grants: readonly Grant[];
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
  | { readonly ok: true; readonly value: T; readonly bytes: number }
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
      | { kind: "text"; path: string; mediaType: string; text: string }
      | { kind: "bytes"; path: string; mediaType: string; base64: string }
    >
  >;
}
