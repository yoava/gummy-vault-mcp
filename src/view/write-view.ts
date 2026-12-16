import type { Bounds, Vault, WriteValue } from "../contracts.js";
import type { Touched, Writer, Written } from "../write/writer.js";
import { invalid, unavailable, type Handled, type Trail } from "./caller-view.js";
import { LimitError } from "./deadline.js";
import type { PathScope } from "./grants.js";
import { parseRel, within } from "./path.js";

export const EXISTS = "already exists";
export const STALE = "revision does not match the file; read it again";
export const FILE_LIMIT = "file limit reached";
export const OLD_ABSENT = "old text not found";
export const OLD_SEVERAL = "old text occurs more than once";
export const TYPE_CHANGE = "a moved file keeps its file type";

const REVISION = /^[0-9a-f]{64}$/u;

export interface WriteViewOptions {
  readonly vault: Vault;
  readonly writer: Writer;
  readonly bounds: Bounds;
  /** True for a path of an allowlisted text type: the only files create and edit write. */
  readonly textPath: (rel: string) => boolean;
  /** The allowlisted media type of a path, or undefined. */
  readonly mediaType: (rel: string) => string | undefined;
}

/**
 * Writes in the caller's view (R33-R38, R57-R60): every path a write
 * touches must be servable and inside one grant, and every refusal leaves
 * the vault unchanged. Writes run one at a time.
 */
export class WriteView {
  readonly #vault: Vault;
  readonly #writer: Writer;
  readonly #bounds: Bounds;
  readonly #textPath: (rel: string) => boolean;
  readonly #mediaType: (rel: string) => string | undefined;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: WriteViewOptions) {
    this.#vault = options.vault;
    this.#writer = options.writer;
    this.#bounds = options.bounds;
    this.#textPath = options.textPath;
    this.#mediaType = options.mediaType;
  }

  create(
    scope: PathScope,
    args: { readonly path?: unknown; readonly content?: unknown },
  ): Promise<Handled<WriteValue>> {
    return this.#serial(async () => {
      const rel = this.#textTarget(scope, args.path);
      if (typeof rel !== "string") return rel;
      if (typeof args.content !== "string") return invalid({ hidden: rel, reason: "invalid-content" });
      const bytes = Buffer.from(args.content, "utf8");
      if (bytes.length > this.#bounds.fileBytes) return limit(rel);
      const written = await this.#writer.create(rel, bytes, (made) => Promise.resolve(this.#approveFolders(scope, rel, made)));
      if (!written.ok) return refused(written, rel);
      return {
        ok: true,
        value: { path: rel, revision: written.revision, ...cleanup(written) },
        trail: { path: rel, bytes: bytes.length, reason: reasonOf(written) },
      };
    });
  }

  edit(
    scope: PathScope,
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
      const rel = this.#textTarget(scope, args.path);
      if (typeof rel !== "string") return rel;
      const change = editOf(args);
      if (change === undefined || typeof args.revision !== "string" || !REVISION.test(args.revision)) {
        return invalid({ hidden: rel, reason: "invalid-edit" });
      }
      let size = 0;
      const written = await this.#writer.update(rel, args.revision, this.#bounds.fileBytes, (current) => {
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(current);
        } catch {
          return "unparseable";
        }
        const next = change(text);
        if (next === "absent" || next === "several") return next;
        const bytes = Buffer.from(next, "utf8");
        size = bytes.length;
        return bytes;
      });
      if (!written.ok) return refused(written, rel);
      return {
        ok: true,
        value: { path: rel, revision: written.revision, ...cleanup(written) },
        trail: { path: rel, bytes: size, reason: reasonOf(written) },
      };
    });
  }

  move(
    scope: PathScope,
    args: { readonly path?: unknown; readonly to?: unknown },
    signal: AbortSignal,
  ): Promise<Handled<WriteValue>> {
    return this.#serial(async () => {
      const from = parseRel(args.path);
      const to = parseRel(args.to);
      if (from === undefined || to === undefined) return unavailable({ reason: "invalid-path" });
      if (within(from, to)) return invalid({ hidden: from, toHidden: to, reason: "into-itself" });
      const written = await this.#writer.move(from, to, (touched) =>
        this.#approve(scope, touched, from, to, signal),
      );
      if (!written.ok) return refused(written, from, to);
      return {
        ok: true,
        value: { path: from, to, ...cleanup(written) },
        trail: { path: from, to, bytes: 0, reason: reasonOf(written) },
      };
    });
  }

  delete(scope: PathScope, args: { readonly path?: unknown }, signal: AbortSignal): Promise<Handled<WriteValue>> {
    return this.#serial(async () => {
      const rel = parseRel(args.path);
      if (rel === undefined) return unavailable({ reason: "invalid-path" });
      const written = await this.#writer.trash(rel, (touched) => this.#approve(scope, touched, rel, undefined, signal));
      if (!written.ok) return refused(written, rel);
      return {
        ok: true,
        value: { path: rel, trash: written.trash, ...cleanup(written) },
        trail: { path: rel, to: written.trash, bytes: 0, reason: reasonOf(written) },
      };
    });
  }

  /** The path of a create or edit when it names an allowlisted text file inside the grant, else the refusal. */
  #textTarget(scope: PathScope, input: unknown): string | Handled<WriteValue> {
    const rel = parseRel(input);
    if (rel === undefined) return unavailable({ reason: "invalid-path" });
    if (!scope.covers(rel)) return unavailable({ hidden: rel, reason: "outside-grant" });
    const rule = this.#vault.pathRule(rel);
    if (rule !== undefined) return unavailable({ hidden: rel, rule, reason: "denied" });
    if (!this.#textPath(rel)) return unavailable({ hidden: rel, rule: "type", reason: "denied" });
    return rel;
  }

  /** Allows the folders a create would make when each passes the folder rules and one grant covers them with the file. */
  #approveFolders(scope: PathScope, rel: string, made: readonly string[]): string | undefined {
    if (made.some((folder) => this.#vault.folderRule(folder) !== undefined)) return "denied";
    return scope.coversAll([rel, ...made.map((folder) => `${folder}/`)]) ? undefined : "outside-grant";
  }

  /**
   * Allows a move or delete when every touched path, at the source and at
   * `to`, and every folder the move would make, passes the path rules, one
   * grant covers them all, every source file is servable now, and a moved
   * file keeps its media type.
   */
  async #approve(
    scope: PathScope,
    touched: Touched,
    from: string,
    to: string | undefined,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const touchedPaths: string[] = [];
    const sourceFiles: string[] = [];
    for (const root of to === undefined ? [from] : [from, to]) {
      const all = [{ rel: root, kind: touched.kind }, ...touched.entries.map((e) => ({ rel: `${root}/${e.rel}`, kind: e.kind }))];
      for (const { rel, kind } of all) {
        const rule = kind === "file" ? this.#vault.pathRule(rel) : this.#vault.folderRule(rel);
        if (rule !== undefined) return "denied";
        touchedPaths.push(kind === "file" ? rel : `${rel}/`);
        if (root === from && kind === "file") sourceFiles.push(rel);
      }
    }
    for (const folder of touched.made) {
      if (this.#vault.folderRule(folder) !== undefined) return "denied";
      touchedPaths.push(`${folder}/`);
    }
    if (!scope.coversAll(touchedPaths)) return "outside-grant";
    for (const rel of sourceFiles) {
      if (signal.aborted) throw new LimitError("time");
      if (!(await this.#vault.get(rel, this.#bounds.fileBytes)).servable) return "denied";
    }
    // Checked last, so only a caller who may see both paths learns of it.
    if (to !== undefined && touched.kind === "file" && this.#mediaType(from) !== this.#mediaType(to)) return "type-change";
    return undefined;
  }

  /** Runs writes one at a time, so no two of this server's writes interleave. */
  #serial<T>(write: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(write);
    this.#queue = result.catch(() => undefined);
    return result;
  }
}

/** The text change an edit asks for, or undefined unless exactly one mode is given. */
function editOf(args: {
  readonly content?: unknown;
  readonly old?: unknown;
  readonly new?: unknown;
  readonly append?: unknown;
}): ((text: string) => string) | undefined {
  const { content, old, append } = args;
  const replacement = args.new;
  const modes = [content !== undefined, old !== undefined || replacement !== undefined, append !== undefined];
  if (modes.filter(Boolean).length !== 1) return undefined;
  if (typeof content === "string") return () => content;
  if (typeof append === "string") return (text) => text + append;
  if (typeof old === "string" && old !== "" && typeof replacement === "string") {
    return (text) => {
      const at = text.indexOf(old);
      if (at === -1) return "absent";
      if (text.indexOf(old, at + 1) !== -1) return "several";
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
      return unavailable(trail(written.refusal));
    default:
      return unavailable(trail(written.reason));
  }
}
