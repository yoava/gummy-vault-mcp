import type { AccessDecision, Bounds, FileFacts, Identity, ToolName, Vault, WriteValue } from "../contracts.js";
import type { Inspection, Touched, Writer, Written } from "../write/writer.js";
import { isCiphertext, type FileAccess, type Judged } from "./access.js";
import { invalid, refusedBy, unavailable, type Handled, type Trail } from "./caller-view.js";
import { LimitError } from "./deadline.js";
import type { WriteRisk } from "../policy/facts.js";
import { GAINABLE } from "../policy/rules.js";
import { extensionOf } from "../policy/vault.js";
import { base64Length, decodeBase64 } from "../upload/base64.js";
import { activeContent } from "../upload/active.js";
import { checkUpload, type Refusal } from "../upload/check.js";
import { CODE_BUNDLES, NEVER_WRITE, UPLOAD_TYPES } from "../upload/types.js";
import { hasBidiControl, parseRel, within } from "./path.js";

export const EXISTS = "already exists";
export const STALE = "revision does not match the file; read it again";
export const FILE_LIMIT = "file limit reached";
export const OLD_ABSENT = "old text not found";
export const OLD_SEVERAL = "old text occurs more than once";
export const TYPE_CHANGE = "a moved file keeps its file type";
export const MOVED_CONTENT = "a moved file must pass the content check of its new type";
export const BAD_BASE64 = "bytes must be standard base64 with padding";
export const CRYPT_UNREQUIRED =
  "refused: git-crypt covers this path and the vault's repository does not set filter.git-crypt.required, so a failed filter could commit it in clear text; run `git config filter.git-crypt.required true` in the vault's repository (for a named key, filter.git-crypt-<key>.required)";
export const CRYPT_UNREADABLE =
  "refused: git-crypt covers this path and the vault's repository configuration could not be read, so it is not known that a failed filter would stop a commit of it in clear text; retry once git can read the repository's configuration";
export const CRYPT_MOVE_OUT =
  "refused: git-crypt covers this note and not the destination, so a later commit would store it in clear text; to allow the move, change .gitattributes so the note is no longer covered, or move it outside this server, with an editor or git";
export const CRYPT_TRASH =
  "refused: git-crypt covers this note and not .trash/, where delete moves it, so a later commit would store it in clear text; to allow the delete, cover .trash/ with git-crypt in .gitattributes or ignore it in .gitignore, or change .gitattributes so the note is no longer covered, or delete it outside this server, with an editor or git";
export const CRYPT_REKEY =
  "refused: a different git-crypt key covers the destination, so a later commit would encrypt this note for other readers; to allow it, change .gitattributes so both paths are under the same key or the note is no longer covered, or move or delete it outside this server, with an editor or git";
export const CRYPT_TEMP =
  "refused: git-crypt covers this path and not the temporary file a write makes beside it, so a commit that picked that file up would store the note in clear text; to allow the write, add `.gvm-*` to .gitignore in the vault's repository";
export const CRYPT_UNKNOWN = "refused: whether git-crypt covers this path could not be determined";

/** An upload check may inflate this many times the largest upload. */
const INFLATE_FACTOR = 4;

const REVISION = /^[0-9a-f]{64}$/u;
/** The writer refusal code for an access-rule or built-in denial whose answer the view already built. */
const DENIED = "denied";
/** The writer refusal code for a move whose file fails its new extension's content check. */
const MOVED = "moved-content";
/** The writer refusal code, and audit reason, of a write to a git-crypt path whose filter is not required (TASK-020). */
const UNREQUIRED = "git-crypt-unrequired";
/** The writer refusal code, and audit reason, of a write to a git-crypt path whose filter setting could not be read. */
const UNREADABLE = "git-crypt-unreadable";
/** The writer refusal code, and audit reason, of a write to a path whose git-crypt coverage is unknown (TASK-020). */
const UNKNOWN_COVERAGE = "git-crypt-unknown";
/** The writer refusal code, and audit reason, of a move or delete taking a git-crypt-covered file to a path git-crypt does not cover (TASK-022). */
const DECRYPTS = "git-crypt-decrypts";
/** The writer refusal code, and audit reason, of a move or delete taking a git-crypt-covered file to a path another git-crypt filter covers (TASK-022). */
const REKEYS = "git-crypt-rekeys";
/** The writer refusal code, and audit reason, of a create or edit of a git-crypt-covered file whose temporary file git-crypt does not cover (TASK-034). */
const BARE_TEMP = "git-crypt-temporary";
/** The audit reason of a write refused because it would shed a restriction (R63). */
const SHEDS = "sheds-restriction";
/** The audit reason of a move refused because it would give its caller an action it lacked at the source (G7). */
export const GAINS = "gains-action";

type WriteAction = Extract<ToolName, "create" | "edit" | "move" | "delete">;

/** Every action a write needs on each path it touches (G10): its own and `list`, and `read` for an edit. */
export const NEEDS: Readonly<Record<WriteAction, readonly ToolName[]>> = {
  create: ["create", "list"],
  edit: ["edit", "list", "read"],
  move: ["move", "list"],
  delete: ["delete", "list"],
};

/** One needed action on one path, decided from the path alone. */
interface Needed {
  readonly action: ToolName;
  readonly judged: Judged;
}

/** Where a write learns whether git-crypt keeps what it stores encrypted: the FactStore, or a test fake. */
export interface CryptGuard {
  writeRisk(rels: readonly string[]): Promise<ReadonlyMap<string, WriteRisk>>;
  /** The git-crypt filter covering each path: "" for none, undefined when unknown. */
  filterOf(rels: readonly string[]): Promise<ReadonlyMap<string, string | undefined>>;
  /** The paths among `rels` that git ignores, so no commit stores them. */
  ignored(rels: readonly string[]): Promise<ReadonlySet<string>>;
}

export interface WriteViewOptions {
  readonly vault: Vault;
  readonly writer: Writer;
  /** Asked about every path a create, edit or move would put content at, and both ends of every file a move or delete takes. */
  readonly crypt: CryptGuard;
  readonly bounds: Bounds;
  readonly access: FileAccess;
  /** True for a path of an allowlisted text type: the only files create and edit write. */
  readonly textPath: (rel: string) => boolean;
  /** The allowlisted media type of a path, or undefined. */
  readonly mediaType: (rel: string) => string | undefined;
  /** Extensions create may write from bytes (R65); none when absent. */
  readonly uploads?: ReadonlySet<string>;
}

/**
 * Writes in the caller's view (R33-R38, R57-R60): every path a write
 * touches must pass the built-in restrictions, the access rules must allow
 * the caller the write's action and `list` on each of them, and `read` for
 * an edit, judged on the state before and after (ADR-003 G7, G10); no
 * write may make a matching limit or deny stop matching a file (R63), and
 * no move may give its caller an action on a file it lacked at the source.
 * No create, edit or move puts content at a path git-crypt covers unless
 * the covering filter is required, or at one whose coverage is unknown
 * (TASK-020), nor through a temporary file the same filter does not cover
 * unless git ignores it (TASK-034), and no move or delete takes a file git-crypt covers to a
 * path it does not cover, a delete's `.trash/` path included unless git
 * ignores it (TASK-022); a caller learns of either only once every other
 * check passed.
 * Every refusal leaves the vault unchanged. Writes run one at a time.
 */
export class WriteView {
  readonly #vault: Vault;
  readonly #writer: Writer;
  readonly #crypt: CryptGuard;
  readonly #bounds: Bounds;
  readonly #access: FileAccess;
  readonly #textPath: (rel: string) => boolean;
  readonly #mediaType: (rel: string) => string | undefined;
  readonly #uploads: ReadonlySet<string>;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: WriteViewOptions) {
    this.#vault = options.vault;
    this.#writer = options.writer;
    this.#crypt = options.crypt;
    this.#bounds = options.bounds;
    this.#access = options.access;
    this.#textPath = options.textPath;
    this.#mediaType = options.mediaType;
    this.#uploads = options.uploads ?? new Set();
  }

  create(
    caller: Identity,
    args: { readonly path?: unknown; readonly content?: unknown; readonly bytes?: unknown },
  ): Promise<Handled<WriteValue>> {
    return this.#serial(async () => {
      // Given bytes, the path must be an upload type (R65); else an allowlisted text type.
      const upload = args.bytes !== undefined;
      const rel = upload ? this.#uploadTarget(args.path) : this.#textTarget(args.path);
      if (typeof rel !== "string") return rel;
      const needed = this.#needed(caller, "create", rel);
      const settled = settledDenial(needed);
      if (settled !== undefined) return refusedBy(rel, settled);
      const bytes = upload ? this.#decoded(rel, args) : this.#encoded(rel, args);
      if (!(bytes instanceof Uint8Array)) return bytes;
      const mediaType = this.#mediaType(rel);
      if (undecided(needed)) {
        const covered = (await this.#access.coverage([rel])).get(rel);
        const denial = this.#denial(caller, needed, this.#access.ofBytes(rel, mediaType, bytes, covered));
        if (denial !== undefined) return refusedBy(rel, denial);
      }
      // The caller's own bytes or text: the reason reveals nothing it did not send.
      const refusal = this.#contentRefusal(rel, bytes, upload);
      if (refusal !== undefined) return contentRefused(rel, refusal, upload ? `upload-${refusal.code}` : refusal.code);
      let denial: Handled<WriteValue> | undefined;
      let allowed = false;
      const written = await guarded(
        () =>
          this.#writer.create(rel, bytes, async (made, temp) => {
            denial = await this.#approveFolders(caller, rel, made);
            const refusal = denial === undefined ? await this.#contentCryptRefusal(rel, temp) : DENIED;
            allowed = refusal === undefined;
            return refusal;
          }),
        () => allowed,
      );
      if (written === undefined) return unavailable({ hidden: rel, reason: "error" });
      if (!written.ok) return denial ?? refused(written, rel);
      return {
        ok: true,
        value: { path: rel, revision: written.revision, ...cleanup(written) },
        trail: { path: rel, bytes: bytes.length, ...(mediaType === undefined ? {} : { mediaType }), reason: reasonOf(written) },
      };
    });
  }

  /** A text create's bytes: `content` alone, as UTF-8, within the file bound. */
  #encoded(rel: string, args: { readonly content?: unknown; readonly bytes?: unknown }): Uint8Array | Handled<WriteValue> {
    if (typeof args.content !== "string" || !args.content.isWellFormed()) return invalid({ hidden: rel, reason: "invalid-content" });
    const bytes = Buffer.from(args.content, "utf8");
    return bytes.length > this.#bounds.fileBytes ? limit(rel) : bytes;
  }

  #largestUpload(): number {
    return Math.min(this.#bounds.uploadBytes, this.#bounds.fileBytes);
  }

  /** An upload's bytes: `bytes` alone, strict base64, within the upload and file bounds, measured before decoding too. */
  #decoded(rel: string, args: { readonly content?: unknown; readonly bytes?: unknown }): Uint8Array | Handled<WriteValue> {
    if (args.content !== undefined || typeof args.bytes !== "string") return invalid({ hidden: rel, reason: "invalid-content" });
    const most = this.#largestUpload();
    if (args.bytes.length > base64Length(most)) return limit(rel);
    const bytes = decodeBase64(args.bytes);
    if (bytes === undefined) return { ok: false, outcome: "invalid", message: BAD_BASE64, trail: { hidden: rel, reason: "invalid-base64" } };
    return bytes.length > most ? limit(rel) : bytes;
  }

  edit(
    caller: Identity,
    args: {
      readonly path?: unknown;
      readonly revision?: unknown;
      readonly content?: unknown;
      readonly old?: unknown;
      readonly new?: unknown;
      readonly append?: unknown;
    },
  ): Promise<Handled<WriteValue>> {
    return this.#serial(async () => {
      const rel = this.#textTarget(args.path);
      if (typeof rel !== "string") return rel;
      const needed = this.#needed(caller, "edit", rel);
      const settled = settledDenial(needed);
      if (settled !== undefined) return refusedBy(rel, settled);
      const change = editOf(args);
      if (change === undefined || typeof args.revision !== "string" || !REVISION.test(args.revision)) {
        return invalid({ hidden: rel, reason: "invalid-edit" });
      }
      // Content facts of the bytes before and after are judged inside the
      // writer's synchronous callbacks, on the bytes it holds; coverage, a
      // path fact, is probed first, since those callbacks may not await. The
      // bytes before are judged ahead of the revision check, so a file the
      // caller may not see answers as a missing one whatever revision is given.
      const content = this.#access.rules.needsContent;
      const covered = content ? (await this.#access.coverage([rel])).get(rel) : undefined;
      const mediaType = this.#mediaType(rel);
      let denial: Handled<WriteValue> | undefined;
      // Set by the callbacks, which TypeScript does not follow.
      const state: { judged: boolean; before?: FileFacts; size: number } = { judged: false, size: 0 };
      const judge = (current: Uint8Array): string | undefined => {
        // Ciphertext on disk is never edited, whatever the rules (R6).
        if (isCiphertext(current)) {
          denial = unavailable({ hidden: rel, rule: "git-crypt", reason: "denied" });
          return DENIED;
        }
        if (content) {
          const before = this.#access.ofBytes(rel, mediaType, current, covered);
          state.before = before;
          const refusedBefore = this.#denial(caller, needed, before);
          if (refusedBefore !== undefined) {
            denial = refusedBy(rel, refusedBefore);
            return DENIED;
          }
        }
        // Only now may the caller see the file, so a later failure is an internal error.
        state.judged = true;
        return undefined;
      };
      const revision = args.revision;
      const written = await guarded(
        () =>
          this.#writer.update(
            rel,
            revision,
            this.#bounds.fileBytes,
            (current) => {
              let text: string;
              try {
                text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(current);
              } catch {
                return "unparseable";
              }
              const next = change(text);
              if (typeof next !== "string") return next.refused;
              // The caller's own edit: the reason reveals nothing it did not send.
              const active = activeContent(this.#extension(rel), next, mediaType);
              if (active !== undefined) {
                denial = contentRefused(rel, active, active.code);
                return DENIED;
              }
              const bytes = Buffer.from(next, "utf8");
              const { before } = state;
              if (before !== undefined) {
                const after = this.#access.ofBytes(rel, mediaType, bytes, covered);
                const refusedAfter = this.#denial(caller, needed, after);
                if (refusedAfter !== undefined) {
                  denial = refusedBy(rel, refusedAfter);
                  return DENIED;
                }
                const shed = this.#shed(before, after);
                if (shed.length > 0) {
                  denial = unavailable({ hidden: rel, rules: shed, reason: SHEDS });
                  return DENIED;
                }
              }
              state.size = bytes.length;
              return bytes;
            },
            judge,
            // Asked last, so it is told only after every other check of the edit.
            (temp) => this.#contentCryptRefusal(rel, temp),
          ),
        () => state.judged,
      );
      if (written === undefined) return unavailable({ hidden: rel, reason: "error" });
      // A file too large to read has unknown content: one the caller may not
      // see with unknown content answers as missing, not as a limit.
      if (!written.ok && written.reason === "too-large" && !state.judged) {
        const hidden = this.#denial(caller, needed, this.#access.pathOnly(rel));
        if (hidden !== undefined) return refusedBy(rel, hidden);
      }
      if (!written.ok) return denial ?? refused(written, rel);
      return {
        ok: true,
        value: { path: rel, revision: written.revision, ...cleanup(written) },
        trail: { path: rel, bytes: state.size, reason: reasonOf(written) },
      };
    });
  }

  move(
    caller: Identity,
    args: { readonly path?: unknown; readonly to?: unknown },
    signal: AbortSignal,
  ): Promise<Handled<WriteValue>> {
    return this.#serial(async () => {
      const from = parseRel(args.path);
      const to = parseRel(args.to);
      if (from === undefined || to === undefined || hasBidiControl(to)) return unavailable({ reason: "invalid-path" });
      if (within(from, to)) return invalid({ hidden: from, toHidden: to, reason: "into-itself" });
      // Before the writer opens anything, so a dot or refused segment is never probed (TASK-026).
      const rule = this.#vault.folderRule(from) ?? this.#vault.folderRule(to);
      if (rule !== undefined) return unavailable({ hidden: from, toHidden: to, rule, reason: "denied" });
      let denied: Denied | undefined;
      // A file moved to another extension must pass that extension's content check, as a create there would; the caller then needs read on it, as the answer tells of its content.
      const checked = this.#extension(from) !== this.#extension(to);
      let held: Uint8Array | undefined;
      let allowed = false;
      const approve = async (touched: Touched): Promise<string | undefined> => {
        const content = checked && touched.kind === "file";
        const outcome = await this.#approve(caller, "move", touched, from, to, signal, content);
        if (typeof outcome === "object") denied = outcome;
        if (typeof outcome === "object") return DENIED;
        if (outcome !== undefined || !content) return outcome;
        // Checked after every other decision, so only a caller who may move and read the file learns of it, and no one else costs the check.
        return held === undefined || this.#contentRefusal(to, held, UPLOAD_TYPES[this.#extension(to)] !== undefined) !== undefined ? MOVED : undefined;
      };
      const written = await guarded(
        () =>
          this.#writer.move(
            from,
            to,
            async (touched) => {
              const refusal = await approve(touched);
              allowed = refusal === undefined;
              return refusal;
            },
            this.#inspection(caller, "move", from, signal, (decision) => (denied = { decision }), checked ? (bytes) => (held = bytes) : undefined),
          ),
        () => allowed,
      );
      if (written === undefined) return unavailable({ hidden: from, toHidden: to, reason: "error" });
      if (!written.ok) return denied === undefined ? walkRefused(written, from, to) : deniedAnswer(denied, from, to);
      return {
        ok: true,
        value: { path: from, to, ...cleanup(written) },
        trail: { path: from, to, bytes: 0, reason: reasonOf(written) },
      };
    });
  }

  delete(caller: Identity, args: { readonly path?: unknown }, signal: AbortSignal): Promise<Handled<WriteValue>> {
    return this.#serial(async () => {
      const rel = parseRel(args.path);
      if (rel === undefined) return unavailable({ reason: "invalid-path" });
      // Before the writer opens anything, so a dot or refused segment is never probed (TASK-026).
      const rule = this.#vault.folderRule(rel);
      if (rule !== undefined) return unavailable({ hidden: rel, rule, reason: "denied" });
      let denied: Denied | undefined;
      let allowed = false;
      const written = await guarded(
        () =>
          this.#writer.trash(
            rel,
            async (touched) => {
              const outcome = await this.#approve(caller, "delete", touched, rel, undefined, signal);
              if (typeof outcome === "object") denied = outcome;
              allowed = outcome === undefined;
              return typeof outcome === "object" ? DENIED : outcome;
            },
            undefined,
            this.#inspection(caller, "delete", rel, signal, (decision) => (denied = { decision })),
          ),
        () => allowed,
      );
      if (written === undefined) return unavailable({ hidden: rel, reason: "error" });
      if (!written.ok) return denied === undefined ? walkRefused(written, rel) : deniedAnswer(denied, rel);
      return {
        ok: true,
        value: { path: rel, trash: written.trash, ...cleanup(written) },
        trail: { path: rel, to: written.trash, bytes: 0, reason: reasonOf(written) },
      };
    });
  }

  /** The path of a create or edit when it names an allowlisted text file the built-ins allow, else the refusal. */
  #textTarget(input: unknown): string | Handled<WriteValue> {
    return this.#target(input, (rel) => this.#textPath(rel));
  }

  /** The path of an upload when it names a type create may write from bytes and the built-ins allow it, else the refusal. */
  #uploadTarget(input: unknown): string | Handled<WriteValue> {
    return this.#target(input, (rel) => this.#uploads.has(this.#extension(rel)));
  }

  /** A create or edit path, or the refusal: never a bidirectional control, a never-written type, or one `typed` rejects. */
  #target(input: unknown, typed: (rel: string) => boolean): string | Handled<WriteValue> {
    const rel = parseRel(input);
    if (rel === undefined || hasBidiControl(rel)) return unavailable({ reason: "invalid-path" });
    const rule = this.#vault.pathRule(rel);
    if (rule !== undefined) return unavailable({ hidden: rel, rule, reason: "denied" });
    if (this.#neverWritten(rel) || !typed(rel)) return unavailable({ hidden: rel, rule: "type", reason: "denied" });
    return rel;
  }

  /**
   * Whether a path names what no write may produce, whatever the
   * configuration: a file whose name has a never-written type, or a folder
   * on the way (or the path itself, for a folder) that ends in a code
   * bundle extension, as a folder named `x.app` runs as a program.
   */
  #neverWritten(rel: string, kind: "file" | "folder" = "file"): boolean {
    const segments = rel.split("/");
    return segments.some((segment, i) => (kind === "file" && i === segments.length - 1 ? NEVER_WRITE : CODE_BUNDLES).includes(extensionOf(segment) ?? ""));
  }

  /** What the content check of `rel`'s extension and configured media type refuses in `bytes`: the upload check for bytes, the script check for text. */
  #contentRefusal(rel: string, bytes: Uint8Array, upload: boolean): Refusal | undefined {
    const extension = this.#extension(rel);
    const mediaType = this.#mediaType(rel) ?? "";
    if (upload) return checkUpload(extension, bytes, { inflateBytes: INFLATE_FACTOR * this.#largestUpload() }, mediaType);
    return activeContent(extension, Buffer.from(bytes).toString("utf8"), mediaType);
  }

  /** Lowercase extension of a path's last segment, "" for none. */
  #extension(rel: string): string {
    return extensionOf(rel.slice(rel.lastIndexOf("/") + 1)) ?? "";
  }

  /** Allows the folders a create would make when each passes the folder rules and the caller may create and list there. */
  async #approveFolders(caller: Identity, rel: string, made: readonly string[]): Promise<Handled<WriteValue> | undefined> {
    if (made.some((folder) => this.#vault.folderRule(folder) !== undefined)) return unavailable({ hidden: rel, reason: "denied" });
    const needed = made.map((folder) => this.#needed(caller, "create", folder, "folder"));
    const settled = settledDenial(needed.flat());
    if (settled !== undefined) return refusedBy(rel, settled);
    if (!needed.some(undecided)) return undefined;
    const facts = await this.#access.folders(made);
    const decision = firstOf(needed.map((n, i) => this.#denialAt(caller, n, facts[i])));
    return decision === undefined ? undefined : refusedBy(rel, decision);
  }

  /**
   * What the writer inspects for a move or delete. The source is refused
   * from its path alone, by the built-in restrictions or a final access-rule
   * denial (given to `deny`) for the kind it is, before anything beneath it
   * is read; otherwise every source file is judged as it is read, keeping
   * its servability and content facts but not its bytes (a file source's
   * bytes go to `held` first, and a file source then also needs `read`),
   * the walk bounded in entries and stopped at the deadline.
   */
  #inspection(
    caller: Identity,
    action: Extract<WriteAction, "move" | "delete">,
    from: string,
    signal: AbortSignal,
    deny: (decision: AccessDecision) => void,
    held?: (bytes: Uint8Array) => void,
  ): Inspection {
    return {
      hold: this.#bounds.fileBytes,
      judge: (status) => {
        const verdict = status.ok ? this.#vault.judge(status.file) : undefined;
        if (verdict?.servable !== true) return { servable: false };
        if (verdict.rel === from) held?.(verdict.bytes);
        // Coverage, a path fact, is probed once for every file in `approve`.
        return { servable: true, facts: this.#access.ofBytes(verdict.rel, verdict.mediaType, verdict.bytes, undefined) };
      },
      maxEntries: this.#bounds.searchFiles,
      checkpoint: () => {
        if (signal.aborted) throw new LimitError("time");
      },
      source: (kind) => {
        if ((kind === "file" ? this.#vault.pathRule(from) : this.#vault.folderRule(from)) !== undefined) return DENIED;
        const settled = settledDenial(this.#needed(caller, action, from, kind, held !== undefined && kind === "file"));
        if (settled === undefined) return undefined;
        deny(settled);
        return DENIED;
      },
    };
  }

  /** Path decisions of every action `action` needs on one path, and `read` when `reads`. */
  #needed(caller: Identity, action: WriteAction, rel: string, kind: "file" | "folder" = "file", reads = false): readonly Needed[] {
    return [...NEEDS[action], ...(reads ? (["read"] as const) : [])].map((need) => ({ action: need, judged: this.#access.byPath(caller, need, rel, kind) }));
  }

  /** The first denial among the needed actions a path decision left open, decided on full facts. */
  #denial(caller: Identity, needed: readonly Needed[], facts: FileFacts): AccessDecision | undefined {
    return firstDenial(needed.filter(({ judged }) => !judged.final).map(({ action }) => this.#access.decide(caller, action, facts)));
  }

  #denialAt(caller: Identity, needed: readonly Needed[], facts: FileFacts | undefined): AccessDecision | undefined {
    if (facts === undefined) return undecided(needed) ? { allowed: false, rules: [], reason: "builtin" } : undefined;
    return this.#denial(caller, needed, facts);
  }

  /** Ids of the restrictions matching a file before a write that no longer match it after (R63). */
  #shed(before: FileFacts, after: FileFacts): readonly string[] {
    const kept = new Set(this.#access.restrictions(after));
    return this.#access.restrictions(before).filter((id) => !kept.has(id));
  }

  /**
   * The allows that would give the caller an action other than create on a
   * moved file that it lacks at the source (G7), or undefined when its
   * actions at the target are a subset. Other principals may gain through allows (G6).
   */
  #gained(caller: Identity, before: FileFacts, after: FileFacts): AccessDecision | undefined {
    for (const action of GAINABLE) {
      const at = this.#access.decide(caller, action, after);
      if (at.allowed && !this.#access.decide(caller, action, before).allowed) return { allowed: false, rules: at.rules };
    }
    return undefined;
  }

  /**
   * Allows a move or delete when every touched path, at the source and at
   * `to`, and every folder the move would make, passes the built-in
   * restrictions; every source file, as the writer judged it, is servable;
   * the caller has every needed action on each path, a moved file judged
   * at `to` with its own content; no moved file sheds a restriction (R63)
   * or gives the caller an action it lacked at the source (G7); and a
   * moved file keeps its media type. With `reads`, the caller also needs
   * `read` on the source file, whose content the move checks.
   */
  async #approve(
    caller: Identity,
    action: Extract<WriteAction, "move" | "delete">,
    touched: Touched,
    from: string,
    to: string | undefined,
    signal: AbortSignal,
    reads = false,
  ): Promise<string | Denied | undefined> {
    const files: { readonly rel: string; readonly at?: string }[] = [];
    const folders: string[] = [...touched.made];
    const all = [{ rel: "", kind: touched.kind }, ...touched.entries.map((e) => ({ rel: `/${e.rel}`, kind: e.kind }))];
    for (const { rel, kind } of all) {
      const source = from + rel;
      const target = to === undefined ? undefined : to + rel;
      // A move never makes a name with a bidirectional control, a file of a never-written type, or a code bundle folder.
      if (target !== undefined && (hasBidiControl(target) || this.#neverWritten(target, kind))) return DENIED;
      for (const path of target === undefined ? [source] : [source, target]) {
        if ((kind === "file" ? this.#vault.pathRule(path) : this.#vault.folderRule(path)) !== undefined) return DENIED;
      }
      if (kind === "file") files.push(target === undefined ? { rel: source } : { rel: source, at: target });
      else folders.push(source, ...(target === undefined ? [] : [target]));
    }
    for (const folder of touched.made) if (this.#vault.folderRule(folder) !== undefined) return DENIED;
    // Path facts settle most decisions before any held file is judged.
    const sourceNeeds = files.map(({ rel }) => this.#needed(caller, action, rel, "file", reads && rel === from));
    const targetNeeds = files.map(({ at }) => (at === undefined ? [] : this.#needed(caller, action, at)));
    const folderNeeds = folders.map((folder) => this.#needed(caller, action, folder, "folder"));
    const settled = settledDenial([...sourceNeeds, ...targetNeeds, ...folderNeeds].flat());
    if (settled !== undefined) return { decision: settled };
    const contents: FileFacts[] = [];
    for (const { rel } of files) {
      if (signal.aborted) throw new LimitError("time");
      const judged = touched.judged?.get(rel);
      if (judged?.servable !== true) return DENIED;
      contents.push(judged.facts);
    }
    const targets = files.flatMap(({ at }) => (at === undefined ? [] : [at]));
    const covered = await this.#access.coverage([...files.map(({ rel }) => rel), ...targets]);
    // Each source's content facts with its coverage, at its own path.
    const sourceFacts = contents.map((facts) => this.#access.moved(facts, facts.path, covered.get(facts.path)));
    const targetFacts = files.map(({ at }, i) => {
      const facts = sourceFacts[i];
      return at === undefined || facts === undefined ? undefined : this.#access.moved(facts, at, covered.get(at));
    });
    const folderFacts = folderNeeds.some(undecided) ? await this.#access.folders(folders) : [];
    const denial = firstOf([
      ...sourceNeeds.map((needed, i) => this.#denialAt(caller, needed, sourceFacts[i])),
      ...targetNeeds.map((needed, i) => this.#denialAt(caller, needed, targetFacts[i])),
      ...folderNeeds.map((needed, i) => this.#denialAt(caller, needed, folderFacts[i])),
    ]);
    if (denial !== undefined) return { decision: denial };
    for (const [i, before] of sourceFacts.entries()) {
      const after = targetFacts[i];
      const shed = after === undefined ? [] : this.#shed(before, after);
      if (shed.length > 0) return { decision: { allowed: false, rules: shed }, reason: SHEDS };
      const gained = after === undefined ? undefined : this.#gained(caller, before, after);
      if (gained !== undefined) return { decision: gained, reason: GAINS };
    }
    // Checked last, so only a caller who may see both paths learns of it.
    if (to !== undefined && touched.kind === "file" && this.#mediaType(from) !== this.#mediaType(to)) return "type-change";
    if (to !== undefined) return await this.#cryptRefusal(targets, files.map(({ rel }) => rel));
    // A delete: each file's own path under the trash folder the writer named.
    const { trash } = touched;
    if (trash === undefined) return UNKNOWN_COVERAGE;
    const sources = files.map(({ rel }) => rel);
    return await this.#cryptRefusal(sources.map((rel) => trash + rel.slice(from.length)), sources, true);
  }

  /**
   * The refusal code of a write that would put content at `rels`, each
   * taken from the path at the same place in `sources` when the write
   * moves files. Refused: a path at either end whose git-crypt coverage
   * is unknown; a file a git-crypt filter covers at its source going to
   * a path none covers (TASK-022), where a later commit would store it in
   * clear text, unless `trash` and git ignores that path; one going to
   * a path another git-crypt filter covers, ignored or not, where a
   * later commit would encrypt it under another key; and content
   * at a path whose covering filter is not required (TASK-020), a trash
   * path included, where a failed filter would do the same.
   */
  async #cryptRefusal(rels: readonly string[], sources: readonly string[] = [], trash = false): Promise<string | undefined> {
    if (rels.length === 0) return undefined;
    const risks = await this.#crypt.writeRisk([...sources, ...rels]);
    // A path the guard left out counts as unknown.
    const risk = (rel: string): WriteRisk => risks.get(rel) ?? "unknown";
    if ([...sources, ...rels].some((rel) => risk(rel) === "unknown")) return UNKNOWN_COVERAGE;
    const bared = rels.filter((rel, i) => risk(rel) === "none" && risk(sources[i] ?? rel) !== "none");
    if (bared.length > 0) {
      if (!trash) return DECRYPTS;
      const ignored = await this.#crypt.ignored(bared);
      if (bared.some((rel) => !ignored.has(rel))) return DECRYPTS;
    }
    // Both ends covered: the filter, and so the key, must be the same.
    const kept = sources.flatMap((source, i) => {
      const rel = rels[i];
      return rel !== undefined && risk(source) !== "none" && risk(rel) !== "none" ? [[source, rel] as const] : [];
    });
    if (kept.length > 0) {
      const filters = await this.#crypt.filterOf(kept.flat());
      const filter = (rel: string): string => filters.get(rel) ?? "";
      // A filter not named for a covered path: coverage changed since it was asked.
      if (kept.some(([source, rel]) => filter(source) === "" || filter(rel) === "")) return UNKNOWN_COVERAGE;
      if (kept.some(([source, rel]) => filter(source) !== filter(rel))) return REKEYS;
    }
    if (rels.some((rel) => risk(rel) === "unreadable")) return UNREADABLE;
    return rels.some((rel) => risk(rel) === "unrequired") ? UNREQUIRED : undefined;
  }

  /**
   * The refusal code of a create or edit of `rel` that writes its content
   * at `temp` first: as `#cryptRefusal`, and refused when git-crypt covers
   * `rel` and neither the same filter covers `temp` nor git ignores it, as
   * a commit during the write, or after a crash left `temp` behind, would
   * store the content in clear text or under another key (TASK-034).
   */
  async #contentCryptRefusal(rel: string, temp: string): Promise<string | undefined> {
    const refusal = await this.#cryptRefusal([rel]);
    if (refusal !== undefined) return refusal;
    const filters = await this.#crypt.filterOf([rel, temp]);
    const filter = filters.get(rel);
    if (filter === undefined) return UNKNOWN_COVERAGE;
    if (filter === "" || filters.get(temp) === filter) return undefined;
    return (await this.#crypt.ignored([temp])).has(temp) ? undefined : BARE_TEMP;
  }

  /** Runs writes one at a time, so no two of this server's writes interleave. */
  #serial<T>(write: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(write);
    this.#queue = result.catch(() => undefined);
    return result;
  }
}

/**
 * Runs a writer call. Until `allowed()` (the policy allowed the call, or
 * judged the file it reads) an error other than a limit is undefined, which
 * the caller answers as a missing path with the path hashed in the audit:
 * an error an open before the decision raises (a name too long, a folder
 * the server cannot search) would tell what is at a path the caller may not
 * see (TASK-026). Later errors are thrown.
 */
async function guarded<T>(call: () => Promise<Written<T>>, allowed: () => boolean): Promise<Written<T> | undefined> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof LimitError || allowed()) throw error;
    return undefined;
  }
}

/**
 * A move or delete refusal not decided by an access rule. Past the entry
 * bound it answers as missing: the walk counted entries hidden from the
 * caller, so "file limit reached" would let a caller that adds files count
 * them (TASK-026).
 */
function walkRefused(written: Exclude<Written<object>, { ok: true }>, rel: string, to?: string): Handled<WriteValue> {
  if (written.reason === "too-large") return unavailable({ hidden: rel, ...(to === undefined ? {} : { toHidden: to }), reason: "file-limit" });
  return refused(written, rel, to);
}

/** An access-rule refusal of a move or delete, answered as not found with the deciding rule ids. */
interface Denied {
  readonly decision: AccessDecision;
  /** The audit reason when not the decision's own. */
  readonly reason?: string;
}

function deniedAnswer(denied: Denied, rel: string, to?: string): Handled<WriteValue> {
  const { decision } = denied;
  return unavailable({
    hidden: rel,
    ...(to === undefined ? {} : { toHidden: to }),
    rules: decision.rules,
    reason: denied.reason ?? decision.reason ?? DENIED,
  });
}

/** The first refusing decision, or undefined when every one allows. */
function firstDenial(decisions: readonly AccessDecision[]): AccessDecision | undefined {
  return decisions.find((decision) => !decision.allowed);
}

function firstOf(denials: readonly (AccessDecision | undefined)[]): AccessDecision | undefined {
  return denials.find((denial) => denial !== undefined);
}

/** The first path decision that is final and refuses. */
function settledDenial(needed: readonly Needed[]): AccessDecision | undefined {
  return firstDenial(needed.filter(({ judged }) => judged.final).map(({ judged }) => judged.decision));
}

/** True when content facts could still change a needed decision. */
function undecided(needed: readonly Needed[]): boolean {
  return needed.some(({ judged }) => !judged.final);
}

/** Why a passage edit found no single place to change; an object, so no text a note may hold reads as a refusal. */
interface PassageRefusal {
  readonly refused: "absent" | "several";
}

/** The text change an edit asks for, or undefined unless exactly one mode is given. */
function editOf(args: {
  readonly content?: unknown;
  readonly old?: unknown;
  readonly new?: unknown;
  readonly append?: unknown;
}): ((text: string) => string | PassageRefusal) | undefined {
  const { content, old, append } = args;
  const replacement = args.new;
  const modes = [content !== undefined, old !== undefined || replacement !== undefined, append !== undefined];
  if (modes.filter(Boolean).length !== 1) return undefined;
  // UTF-8 cannot hold a lone surrogate: it would be stored as U+FFFD, or cut half of an emoji out of the note.
  if ([content, old, replacement, append].some((part) => typeof part === "string" && !part.isWellFormed())) return undefined;
  if (typeof content === "string") return () => content;
  if (typeof append === "string") return (text) => text + append;
  if (typeof old === "string" && old !== "" && typeof replacement === "string") {
    return (text) => {
      const at = text.indexOf(old);
      if (at === -1) return { refused: "absent" };
      if (text.indexOf(old, at + 1) !== -1) return { refused: "several" };
      return text.slice(0, at) + replacement + text.slice(at + old.length);
    };
  }
  return undefined;
}

/** Marks a committed write whose cleanup failed afterwards (ADR-002). */
function cleanup(written: { readonly cleanupFailed?: true }): { cleanupFailed?: true } {
  return written.cleanupFailed === true ? { cleanupFailed: true } : {};
}

function reasonOf(written: { readonly cleanupFailed?: true }): string {
  return written.cleanupFailed === true ? "cleanup-failed" : "ok";
}

function limit(rel: string): Handled<WriteValue> {
  return { ok: false, outcome: "limit", message: FILE_LIMIT, trail: { hidden: rel, reason: "file-limit" } };
}

/** Maps a writer refusal to the caller's answer; paths stay hashed in the audit. */
/** A write refused for content the caller sent: invalid, with the check's message, audited with `reason`. */
function contentRefused(rel: string, refusal: Refusal, reason: string): Handled<WriteValue> {
  return { ok: false, outcome: "invalid", message: refusal.message, trail: { hidden: rel, reason } };
}

function refused(written: Exclude<Written<object>, { ok: true }>, rel: string, to?: string): Handled<WriteValue> {
  const trail = (reason: string): Trail => ({ hidden: rel, ...(to === undefined ? {} : { toHidden: to }), reason });
  switch (written.reason) {
    case "exists":
      return { ok: false, outcome: "conflict", message: EXISTS, trail: trail("exists") };
    case "conflict":
      return { ok: false, outcome: "conflict", message: STALE, trail: trail("stale-revision") };
    case "too-large":
      return limit(rel);
    case "refused":
      if (written.refusal === "absent") return { ok: false, outcome: "invalid", message: OLD_ABSENT, trail: trail("old-absent") };
      if (written.refusal === "several") {
        return { ok: false, outcome: "invalid", message: OLD_SEVERAL, trail: trail("old-several") };
      }
      if (written.refusal === "type-change") {
        return { ok: false, outcome: "invalid", message: TYPE_CHANGE, trail: trail("type-change") };
      }
      // The file's content is not echoed: the mover may lack read on it.
      if (written.refusal === MOVED) return { ok: false, outcome: "invalid", message: MOVED_CONTENT, trail: trail(MOVED) };
      // Coverage of a path the caller may write at; the content is not echoed.
      if (written.refusal === UNREQUIRED) return { ok: false, outcome: "forbidden", message: CRYPT_UNREQUIRED, trail: { ...trail(UNREQUIRED), rule: "git-crypt" } };
      if (written.refusal === UNREADABLE) return { ok: false, outcome: "forbidden", message: CRYPT_UNREADABLE, trail: { ...trail(UNREADABLE), rule: "git-crypt" } };
      if (written.refusal === REKEYS) {
        return { ok: false, outcome: "forbidden", message: CRYPT_REKEY, trail: { ...trail(REKEYS), rule: "git-crypt" } };
      }
      if (written.refusal === DECRYPTS) {
        return { ok: false, outcome: "forbidden", message: to === undefined ? CRYPT_TRASH : CRYPT_MOVE_OUT, trail: { ...trail(DECRYPTS), rule: "git-crypt" } };
      }
      if (written.refusal === BARE_TEMP) return { ok: false, outcome: "forbidden", message: CRYPT_TEMP, trail: { ...trail(BARE_TEMP), rule: "git-crypt" } };
      if (written.refusal === UNKNOWN_COVERAGE) return { ok: false, outcome: "forbidden", message: CRYPT_UNKNOWN, trail: { ...trail(UNKNOWN_COVERAGE), rule: "git-crypt" } };
      return unavailable(trail(written.refusal));
    default:
      return unavailable(trail(written.reason));
  }
}
