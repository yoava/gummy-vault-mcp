import type { AccessDecision, Bounds, FileFacts, Identity, ToolName, Vault, WriteValue } from "../contracts.js";
import type { Touched, Writer, Written } from "../write/writer.js";
import { isCiphertext, type FileAccess } from "./access.js";
import { invalid, refusedBy, unavailable, type Handled, type Trail } from "./caller-view.js";
import { LimitError } from "./deadline.js";
import { parseRel, within } from "./path.js";

export const EXISTS = "already exists";
export const STALE = "revision does not match the file; read it again";
export const FILE_LIMIT = "file limit reached";
export const OLD_ABSENT = "old text not found";
export const OLD_SEVERAL = "old text occurs more than once";
export const TYPE_CHANGE = "a moved file keeps its file type";

const REVISION = /^[0-9a-f]{64}$/u;
/** The writer refusal code for an access-rule or built-in denial whose answer the view already built. */
const DENIED = "denied";

export interface WriteViewOptions {
  readonly vault: Vault;
  readonly writer: Writer;
  readonly bounds: Bounds;
  readonly access: FileAccess;
  /** True for a path of an allowlisted text type: the only files create and edit write. */
  readonly textPath: (rel: string) => boolean;
  /** The allowlisted media type of a path, or undefined. */
  readonly mediaType: (rel: string) => string | undefined;
}

/**
 * Writes in the caller's view (R33-R38, R57-R60): every path a write
 * touches must pass the built-in restrictions and the access rules must
 * allow the caller the write's action on each of them (ADR-003 G7), and
 * every refusal leaves the vault unchanged. Writes run one at a time.
 */
export class WriteView {
  readonly #vault: Vault;
  readonly #writer: Writer;
  readonly #bounds: Bounds;
  readonly #access: FileAccess;
  readonly #textPath: (rel: string) => boolean;
  readonly #mediaType: (rel: string) => string | undefined;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: WriteViewOptions) {
    this.#vault = options.vault;
    this.#writer = options.writer;
    this.#bounds = options.bounds;
    this.#access = options.access;
    this.#textPath = options.textPath;
    this.#mediaType = options.mediaType;
  }

  create(
    caller: Identity,
    args: { readonly path?: unknown; readonly content?: unknown },
  ): Promise<Handled<WriteValue>> {
    return this.#serial(async () => {
      const rel = this.#textTarget(args.path);
      if (typeof rel !== "string") return rel;
      const judged = this.#access.byPath(caller, "create", rel);
      if (judged.final && !judged.decision.allowed) return refusedBy(rel, judged.decision);
      if (typeof args.content !== "string") return invalid({ hidden: rel, reason: "invalid-content" });
      const bytes = Buffer.from(args.content, "utf8");
      if (bytes.length > this.#bounds.fileBytes) return limit(rel);
      if (!judged.final) {
        const covered = await this.#access.coverage([rel]);
        const decision = this.#access.decide(caller, "create", this.#access.ofBytes(rel, this.#mediaType(rel), bytes, covered.get(rel)));
        if (!decision.allowed) return refusedBy(rel, decision);
      }
      let denial: Handled<WriteValue> | undefined;
      const written = await this.#writer.create(rel, bytes, async (made) => {
        denial = await this.#approveFolders(caller, rel, made);
        return denial === undefined ? undefined : DENIED;
      });
      if (!written.ok) return denial ?? refused(written, rel);
      return {
        ok: true,
        value: { path: rel, revision: written.revision, ...cleanup(written) },
        trail: { path: rel, bytes: bytes.length, reason: reasonOf(written) },
      };
    });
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
      const judged = this.#access.byPath(caller, "edit", rel);
      if (judged.final && !judged.decision.allowed) return refusedBy(rel, judged.decision);
      const change = editOf(args);
      if (change === undefined || typeof args.revision !== "string" || !REVISION.test(args.revision)) {
        return invalid({ hidden: rel, reason: "invalid-edit" });
      }
      // Coverage is probed before the writer's synchronous callback, which may not await.
      const covered = judged.final ? undefined : (await this.#access.coverage([rel])).get(rel);
      const mediaType = this.#mediaType(rel);
      let denial: Handled<WriteValue> | undefined;
      let size = 0;
      const written = await this.#writer.update(rel, args.revision, this.#bounds.fileBytes, (current) => {
        // Ciphertext on disk is never edited, whatever the rules (R6).
        if (isCiphertext(current)) {
          denial = unavailable({ hidden: rel, rule: "git-crypt", reason: "denied" });
          return DENIED;
        }
        if (!judged.final) {
          const decision = this.#access.decide(caller, "edit", this.#access.ofBytes(rel, mediaType, current, covered));
          if (!decision.allowed) {
            denial = refusedBy(rel, decision);
            return DENIED;
          }
        }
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
      if (!written.ok) return denial ?? refused(written, rel);
      return {
        ok: true,
        value: { path: rel, revision: written.revision, ...cleanup(written) },
        trail: { path: rel, bytes: size, reason: reasonOf(written) },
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
      if (from === undefined || to === undefined) return unavailable({ reason: "invalid-path" });
      if (within(from, to)) return invalid({ hidden: from, toHidden: to, reason: "into-itself" });
      let denied: Denied | undefined;
      const written = await this.#writer.move(from, to, async (touched) => {
        const outcome = await this.#approve(caller, "move", touched, from, to, signal);
        if (typeof outcome === "object") denied = outcome;
        return typeof outcome === "object" ? DENIED : outcome;
      });
      if (!written.ok) return denied === undefined ? refused(written, from, to) : deniedAnswer(denied, from, to);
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
      let denied: Denied | undefined;
      const written = await this.#writer.trash(rel, async (touched) => {
        const outcome = await this.#approve(caller, "delete", touched, rel, undefined, signal);
        if (typeof outcome === "object") denied = outcome;
        return typeof outcome === "object" ? DENIED : outcome;
      });
      if (!written.ok) return denied === undefined ? refused(written, rel) : deniedAnswer(denied, rel);
      return {
        ok: true,
        value: { path: rel, trash: written.trash, ...cleanup(written) },
        trail: { path: rel, to: written.trash, bytes: 0, reason: reasonOf(written) },
      };
    });
  }

  /** The path of a create or edit when it names an allowlisted text file the built-ins allow, else the refusal. */
  #textTarget(input: unknown): string | Handled<WriteValue> {
    const rel = parseRel(input);
    if (rel === undefined) return unavailable({ reason: "invalid-path" });
    const rule = this.#vault.pathRule(rel);
    if (rule !== undefined) return unavailable({ hidden: rel, rule, reason: "denied" });
    if (!this.#textPath(rel)) return unavailable({ hidden: rel, rule: "type", reason: "denied" });
    return rel;
  }

  /** Allows the folders a create would make when each passes the folder rules and the caller may create there. */
  async #approveFolders(caller: Identity, rel: string, made: readonly string[]): Promise<Handled<WriteValue> | undefined> {
    if (made.some((folder) => this.#vault.folderRule(folder) !== undefined)) return unavailable({ hidden: rel, reason: "denied" });
    const facts = await this.#access.folders(made);
    const decision = firstDenial(facts.map((f) => this.#access.decide(caller, "create", f)));
    return decision === undefined ? undefined : refusedBy(rel, decision);
  }

  /**
   * Allows a move or delete when every touched path, at the source and at
   * `to`, and every folder the move would make, passes the path rules,
   * every source file is servable now, the caller has the action on each
   * of them (a moved file judged at `to` with its own content), and a
   * moved file keeps its media type.
   */
  async #approve(
    caller: Identity,
    action: Extract<ToolName, "move" | "delete">,
    touched: Touched,
    from: string,
    to: string | undefined,
    signal: AbortSignal,
  ): Promise<string | Denied | undefined> {
    const files: { readonly rel: string; readonly at?: string }[] = [];
    const folders: string[] = [...touched.made];
    const all = [{ rel: "", kind: touched.kind }, ...touched.entries.map((e) => ({ rel: `/${e.rel}`, kind: e.kind }))];
    for (const { rel, kind } of all) {
      const source = from + rel;
      const target = to === undefined ? undefined : to + rel;
      for (const path of target === undefined ? [source] : [source, target]) {
        if ((kind === "file" ? this.#vault.pathRule(path) : this.#vault.folderRule(path)) !== undefined) return DENIED;
      }
      if (kind === "file") files.push(target === undefined ? { rel: source } : { rel: source, at: target });
      else folders.push(source, ...(target === undefined ? [] : [target]));
    }
    for (const folder of touched.made) if (this.#vault.folderRule(folder) !== undefined) return DENIED;
    // Path facts settle most decisions before any file is opened.
    const paths = [
      ...files.flatMap(({ rel, at }) => [rel, ...(at === undefined ? [] : [at])].map((path) => ({ path, kind: "file" as const }))),
      ...folders.map((path) => ({ path, kind: "folder" as const })),
    ];
    const byPath = paths.map(({ path, kind }) => this.#access.byPath(caller, action, path, kind));
    const settled = firstDenial(byPath.filter(({ final }) => final).map(({ decision }) => decision));
    if (settled !== undefined) return { decision: settled };
    const opened = [];
    for (const { rel } of files) {
      if (signal.aborted) throw new LimitError("time");
      const verdict = await this.#vault.get(rel, this.#bounds.fileBytes);
      if (!verdict.servable) return DENIED;
      opened.push(verdict);
    }
    if (byPath.some(({ final }) => !final)) {
      const sourceFacts = await this.#access.opened(opened);
      const targets = files.flatMap(({ at }) => (at === undefined ? [] : [at]));
      const covered = await this.#access.coverage(targets);
      const facts: FileFacts[] = [...sourceFacts, ...(await this.#access.folders(folders))];
      files.forEach(({ at }, i) => {
        const source = sourceFacts[i];
        if (at !== undefined && source !== undefined) facts.push(this.#access.moved(source, at, covered.get(at)));
      });
      const denial = firstDenial(facts.map((f) => this.#access.decide(caller, action, f)));
      if (denial !== undefined) return { decision: denial };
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

/** An access-rule refusal of a move or delete, answered as not found with the deciding rule ids. */
interface Denied {
  readonly decision: AccessDecision;
}

function deniedAnswer(denied: Denied, rel: string, to?: string): Handled<WriteValue> {
  const { decision } = denied;
  return unavailable({
    hidden: rel,
    ...(to === undefined ? {} : { toHidden: to }),
    rules: decision.rules,
    reason: decision.reason ?? DENIED,
  });
}

/** The first refusing decision, or undefined when every one allows. */
function firstDenial(decisions: readonly AccessDecision[]): AccessDecision | undefined {
  return decisions.find((decision) => !decision.allowed);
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
