/**
 * `explain` and `audit` (ADR-003 "Change safety", R64): what the access
 * rules let one caller do, computed by the server's own code (the vault's
 * built-in restrictions, `FileAccess` facts, `AccessRules` decisions) and
 * formatted for an operator. Read-only: no audit record, no state written,
 * no network. Neither prints file content; `audit` prints file names only
 * when asked.
 */
import type { AccessDecision, Config, FileFacts, Identity, RulesDocument, ToolName, Vault } from "../contracts.js";
import { isCiphertext, type FileAccess, type Opened } from "../view/access.js";
import { looseFold } from "../view/fold.js";
import { segmentsOf } from "../resolver/resolver.js";
import { parseRel } from "../view/path.js";
import { NEEDS as WRITE_NEEDS } from "../view/write-view.js";
import { ACTIONS, GAINABLE } from "./rules.js";
import { extensionOf, isTextPath, mediaTypeOf } from "./vault.js";

/** Every action an action needs on its path (G10), as the views require them; search's content hits also need read. */
const NEEDS: Readonly<Record<ToolName, readonly ToolName[]>> = {
  list: ["list"],
  search: ["search", "list"],
  read: ["read"],
  ...WRITE_NEEDS,
};
const WRITES: ReadonlySet<ToolName> = new Set(Object.keys(WRITE_NEEDS) as ToolName[]);
/** Actions the built-in ciphertext restriction refuses whatever the rules (R6); search loses content hits only. */
const CIPHERTEXT_REFUSES: ReadonlySet<ToolName> = new Set(["read", "edit"]);
/** Actions the views take only on an allowlisted text type: search opens only text, edit writes only text, create writes text or an upload type. */
const TEXT_ONLY: ReadonlySet<ToolName> = new Set(["search", "create", "edit"]);
/** Files judged per facts call, as the list view batches them. */
const BATCH = 256;

/** What `explain` and `audit` read: the server's vault and access, and the configuration they need. */
export interface Inspection {
  readonly vault: Vault;
  readonly access: FileAccess;
  readonly types: Config["types"];
  /** Extensions create may write from bytes (R65); none when absent. */
  readonly uploads?: ReadonlySet<string>;
  readonly fileBytes: number;
  /** Whether the server offers the write tools (`writes: true`). */
  readonly writes: boolean;
}

/**
 * The caller `--as` names: a principal id from the configuration (its
 * issuer with its subject or email), or an issuer and a subject.
 */
export function callerOf(doc: RulesDocument, as: readonly [string] | readonly [string, string]): Identity {
  if (as.length === 2) return { issuer: as[0], subject: as[1] };
  const [id] = as;
  const principal = Object.hasOwn(doc.principals, id) ? doc.principals[id] : undefined;
  if (principal === undefined) {
    throw new Error(`--as: ${JSON.stringify(id)} is not a principal id in the configuration; give one, or an issuer and a subject`);
  }
  // An email principal names any subject; no principal has an empty subject, so "" matches only through the email.
  return principal.email !== undefined
    ? { issuer: principal.issuer, subject: "", email: principal.email }
    : { issuer: principal.issuer, subject: principal.subject };
}

/** One needed action's decision on one path. */
export interface Need {
  readonly action: ToolName;
  readonly decision: AccessDecision;
}

/** One path of an explained action: its built-in restriction, its needed decisions, and its facts. */
export interface End {
  readonly path: string;
  /** The built-in restriction refusing the action here, if any (ADR-003 step 1). */
  readonly builtin?: string;
  readonly needs: readonly Need[];
  readonly facts: FileFacts;
}

export interface Explanation {
  readonly caller: Identity;
  readonly action: ToolName;
  readonly allowed: boolean;
  /** Why it was refused: writes-off, builtin, no-allow, limit, deny, sheds-restriction, gains-action, type-change or exists. */
  readonly reason?: string;
  /** The deciding rule ids: the granting allows, or the restrictions that refused. */
  readonly rules: readonly string[];
  readonly from: End;
  /** A move's target, judged with the moved file's content facts. */
  readonly to?: End;
  /** A move's restrictions matching the source that would not match the target (R63). */
  readonly shed?: readonly string[];
  /** Actions a move would give the caller on the file that it lacks at the source (G7). */
  readonly gained?: readonly ToolName[];
  readonly notes: readonly string[];
}

/** Decides one action on one file, or a move between two paths, as the server would, with every fact. */
export async function explain(
  inspection: Inspection,
  args: { readonly caller: Identity; readonly action: ToolName; readonly path: string; readonly to?: string },
): Promise<Explanation> {
  const { vault, access, types } = inspection;
  const { caller, action } = args;
  const { rel, target } = explainOperands(args);
  const notes: string[] = [];
  let builtin = vault.pathRule(rel) ?? builtinOf(types, inspection.uploads, action, rel, false);
  let facts: FileFacts;
  const verdict = builtin === undefined ? await vault.get(rel, inspection.fileBytes) : undefined;
  if (verdict?.servable === true) {
    const [opened] = await access.opened([verdict]);
    facts = opened ?? access.pathOnly(rel);
    if (isCiphertext(verdict.bytes)) {
      builtin = builtinOf(types, inspection.uploads, action, rel, true);
      if (action === "search") notes.push("ciphertext on disk: search finds it by name only");
    }
  } else {
    const covered = (await access.coverage([rel])).get(rel);
    const creates = action === "create" && verdict?.rule === "missing";
    if (builtin === undefined && verdict !== undefined && !creates) builtin = verdict.rule;
    if (creates) {
      // The server judges the content sent; shown here for a note with no frontmatter or tags.
      facts = access.ofBytes(rel, mediaTypeOf(types, rel), new Uint8Array(), covered);
      notes.push(
        isTextPath(types, rel)
          ? "create: content facts are those of an empty note; the server judges the content sent"
          : "create: an upload has the content facts of a file that is not Markdown; the server checks the bytes sent",
      );
    } else {
      facts = { ...access.pathOnly(rel), gitCryptCovered: covered };
    }
  }
  const from: End = { path: rel, ...(builtin === undefined ? {} : { builtin }), needs: needs(access, caller, action, facts), facts };
  const state = { writesOff: WRITES.has(action) && !inspection.writes, exists: action === "create" && verdict?.servable === true };
  if (target === undefined) return conclude(caller, action, from, undefined, undefined, state, notes);

  const covered = (await access.coverage([target])).get(target);
  const moved = access.moved(facts, target, covered);
  const toBuiltin = vault.pathRule(target);
  const to: End = {
    path: target,
    ...(toBuiltin === undefined ? {} : { builtin: toBuiltin }),
    needs: needs(access, caller, action, moved),
    facts: moved,
  };
  const kept = new Set(access.restrictions(moved));
  const shed = access.restrictions(facts).filter((id) => !kept.has(id));
  const gained = GAINABLE.filter((each) => access.decide(caller, each, moved).allowed && !access.decide(caller, each, facts).allowed);
  const typeChange = mediaTypeOf(types, rel) !== mediaTypeOf(types, target);
  const first = gained[0];
  const gainedBy = first === undefined ? [] : access.decide(caller, first, moved).rules;
  return conclude(caller, action, from, to, { shed, gained, gainedBy, typeChange }, state, notes);
}

/** The built-in restriction (ADR-003 step 1) an opened file's type or ciphertext puts on an action. */
function builtinOf(
  types: Config["types"],
  uploads: ReadonlySet<string> | undefined,
  action: ToolName,
  rel: string,
  ciphertext: boolean,
): string | undefined {
  const upload = action === "create" && uploads?.has(extensionOf(rel.slice(rel.lastIndexOf("/") + 1)) ?? "") === true;
  if (TEXT_ONLY.has(action) && !upload && !isTextPath(types, rel)) return "type";
  if (ciphertext && CIPHERTEXT_REFUSES.has(action)) return "git-crypt";
  return undefined;
}

/** A path the server could serve: parseRel's form and every segment one the resolver opens (TASK-006 AC-2). */
/**
 * An explanation's operands as vault paths, throwing for a spelling none
 * has; run before anything is read, so a refused spelling never reaches
 * the configuration, the resolver or git.
 */
export function explainOperands(args: { readonly path: string; readonly to?: string }): { rel: string; target: string | undefined } {
  return { rel: vaultPath(args.path, "--path"), target: args.to === undefined ? undefined : vaultPath(args.to, "--to") };
}

function vaultPath(input: string, flag: string): string {
  const rel = parseRel(input);
  if (rel === undefined || segmentsOf(rel) === undefined) throw new Error(`${flag}: ${JSON.stringify(input)} is not a vault path`);
  return rel;
}

function needs(access: FileAccess, caller: Identity, action: ToolName, facts: FileFacts): readonly Need[] {
  return NEEDS[action].map((need) => ({ action: need, decision: access.decide(caller, need, facts) }));
}

/** What a move changes for the moved file, judged by the server after both ends' needed actions. */
interface MoveCheck {
  readonly shed: readonly string[];
  readonly gained: readonly ToolName[];
  /** The allows granting the first gained action at the target. */
  readonly gainedBy: readonly string[];
  readonly typeChange: boolean;
}

function conclude(
  caller: Identity,
  action: ToolName,
  from: End,
  to: End | undefined,
  move: MoveCheck | undefined,
  state: { readonly writesOff: boolean; readonly exists: boolean },
  notes: readonly string[],
): Explanation {
  const base = {
    caller,
    action,
    from,
    ...(to === undefined ? {} : { to }),
    ...(move === undefined ? {} : { shed: move.shed, gained: move.gained }),
    notes,
  };
  const ends = to === undefined ? [from] : [from, to];
  // With writes off the server offers no write tool, whatever the rules.
  if (state.writesOff) return { ...base, allowed: false, reason: "writes-off", rules: [] };
  if (ends.some((end) => end.builtin !== undefined)) return { ...base, allowed: false, reason: "builtin", rules: [] };
  const refusal = ends.flatMap((end) => end.needs).find((need) => !need.decision.allowed)?.decision;
  if (refusal !== undefined) return { ...base, allowed: false, reason: refusal.reason ?? "denied", rules: refusal.rules };
  if (move !== undefined && move.shed.length > 0) return { ...base, allowed: false, reason: "sheds-restriction", rules: move.shed };
  if (move !== undefined && move.gained.length > 0) return { ...base, allowed: false, reason: "gains-action", rules: move.gainedBy };
  if (move?.typeChange === true) return { ...base, allowed: false, reason: "type-change", rules: [] };
  // Create never overwrites; the rules allow it, but this file is in the way.
  if (state.exists) return { ...base, allowed: false, reason: "exists", rules: [] };
  const granting = ends.flatMap((end) => end.needs.filter((need) => need.action === action).flatMap((need) => need.decision.rules));
  return { ...base, allowed: true, rules: [...new Set(granting)].sort() };
}

/** The explanation as lines: decision, deciding rules, built-ins, each needed action, and every fact. */
export function formatExplanation(explanation: Explanation, propertyKeys: ReadonlySet<string>): string[] {
  const { caller, action, allowed, reason, rules, from, to, shed } = explanation;
  const lines = [
    `caller: ${caller.issuer} ${caller.email ?? caller.subject}`,
    `action: ${action}`,
    `decision: ${allowed ? "allowed" : `refused (${reason ?? "denied"})`}`,
    `rules: ${list(rules)}`,
  ];
  const prefix = to === undefined ? "" : "from ";
  lines.push(...formatEnd(from, prefix, propertyKeys));
  if (to !== undefined) {
    lines.push(...formatEnd(to, "to ", propertyKeys));
    lines.push(`R63: ${shed === undefined || shed.length === 0 ? "keeps every restriction" : `sheds ${shed.join(", ")}`}`);
    const { gained } = explanation;
    lines.push(`G7: ${gained === undefined || gained.length === 0 ? "gives the caller no action" : `gives the caller ${gained.join(", ")}`}`);
  }
  if (reason === "type-change") lines.push("type: a moved file keeps its file type");
  for (const note of explanation.notes) lines.push(`note: ${note}`);
  return lines;
}

function formatEnd(end: End, prefix: string, propertyKeys: ReadonlySet<string>): string[] {
  const lines = [`${prefix}path: ${end.path}`, `${prefix}builtin: ${end.builtin ?? "none"}`];
  for (const { action, decision } of end.needs) lines.push(`${prefix}need ${action}: ${formatDecision(decision)}`);
  return [...lines, ...formatFacts(end.facts, propertyKeys).map((line) => `${prefix}fact ${line}`)];
}

function formatDecision(decision: AccessDecision): string {
  if (decision.allowed) return `allowed by ${list(decision.rules)}`;
  if (decision.reason === "no-allow") return "refused: no allow grants it";
  return `refused by ${list(decision.rules)} (${decision.reason ?? "denied"})`;
}

/** Each fact a rule may test; properties only for keys some rule reads; unknown shown as unknown. */
function formatFacts(facts: FileFacts, propertyKeys: ReadonlySet<string>): string[] {
  const lines = [`kind: ${facts.kind}`, `extension: ${facts.extension ?? "none"}`];
  for (const key of [...propertyKeys].sort()) lines.push(`property ${key}: ${propertyValue(facts, key)}`);
  const { tags } = facts;
  lines.push(`tags: ${tags === "unknown" ? "unknown" : list([...tags].sort())}`);
  if (facts.seenTags !== undefined) lines.push(`tags that look the same, or parts of one: ${list([...facts.seenTags].sort())}`);
  lines.push(`gitCrypt coverage: ${tri(facts.gitCryptCovered)}`);
  lines.push(`gitCrypt header: ${tri(facts.encrypted)}`);
  return lines;
}

/** The values of every frontmatter key a property selector on `key` reads. */
function propertyValue(facts: FileFacts, key: string): string {
  if (facts.properties === "unknown") return "unknown";
  const values = [...facts.properties].filter(([actual]) => looseFold(actual) === looseFold(key)).map(([, value]) => JSON.stringify(value));
  return values.length === 0 ? "absent" : values.join(", ");
}

function tri(value: boolean | undefined): string {
  return value === undefined ? "unknown" : String(value);
}

function list(items: readonly string[]): string {
  return items.length === 0 ? "none" : items.join(", ");
}

/** One action's count: files the caller may act on, with their paths. */
export interface ActionCount {
  readonly action: ToolName;
  /** Undefined when the action is a write and writes are off: the tool is not offered. */
  readonly count: number | undefined;
  readonly paths: readonly string[];
}

/** One limit or deny: files it matched, and actions it removed from the caller. */
export interface RestrictionCount {
  readonly id: string;
  readonly effect: "limit" | "deny";
  readonly matched: number;
  /** (file, action) pairs an allow granted the caller that this restriction refused. */
  readonly removed: number;
  readonly paths: readonly string[];
}

export interface AuditReport {
  /** Servable files walked. */
  readonly files: number;
  readonly actions: readonly ActionCount[];
  readonly restrictions: readonly RestrictionCount[];
}

/**
 * Walks the vault as the server does (candidates past the built-in path
 * restrictions, opened through the vault, facts in batches) and counts, for
 * the caller, the files each action may act on and each restriction's
 * matches and removals.
 */
export async function auditAccess(
  inspection: Inspection,
  args: { readonly caller: Identity; readonly doc: RulesDocument },
): Promise<AuditReport> {
  const { vault, access, types } = inspection;
  const { caller } = args;
  const actions = new Map(ACTIONS.map((action) => [action, [] as string[]]));
  const restrictions = new Map<string, { effect: "limit" | "deny"; removed: number; paths: string[] }>();
  for (const rule of args.doc.rules) {
    if (rule.limit !== undefined) restrictions.set(rule.id, { effect: "limit", removed: 0, paths: [] });
    else if (rule.deny !== undefined) restrictions.set(rule.id, { effect: "deny", removed: 0, paths: [] });
  }
  let files = 0;
  const pending: Opened[] = [];
  const flush = async (): Promise<void> => {
    const facts = await access.opened(pending);
    pending.forEach((file, i) => {
      const fileFacts = facts[i];
      if (fileFacts === undefined) return;
      files++;
      const decisions = new Map(ACTIONS.map((action) => [action, access.decide(caller, action, fileFacts)]));
      const ciphertext = isCiphertext(file.bytes);
      for (const action of ACTIONS) {
        const builtin = builtinOf(types, inspection.uploads, action, file.rel, ciphertext);
        if (builtin === undefined && NEEDS[action].every((need) => decisions.get(need)?.allowed === true)) actions.get(action)?.push(file.rel);
        const decision = decisions.get(action);
        if (decision?.reason !== "limit" && decision?.reason !== "deny") continue;
        for (const id of decision.rules) {
          const counted = restrictions.get(id);
          if (counted !== undefined) counted.removed++;
        }
      }
      for (const id of access.restrictions(fileFacts)) restrictions.get(id)?.paths.push(file.rel);
    });
    pending.length = 0;
  };
  for await (const rel of vault.candidates()) {
    const verdict = await vault.get(rel, inspection.fileBytes);
    if (!verdict.servable) continue;
    pending.push(verdict);
    if (pending.length >= BATCH) await flush();
  }
  await flush();
  return {
    files,
    actions: ACTIONS.map((action) => {
      const paths = actions.get(action) ?? [];
      return !inspection.writes && WRITES.has(action) ? { action, count: undefined, paths: [] } : { action, count: paths.length, paths };
    }),
    restrictions: [...restrictions].map(([id, counted]) => ({
      id,
      effect: counted.effect,
      matched: counted.paths.length,
      removed: counted.removed,
      paths: counted.paths,
    })),
  };
}

/** The report as lines; file names only with `list`, each indented under its count. */
export function formatAudit(report: AuditReport, caller: Identity, withPaths: boolean): string[] {
  const lines = [`caller: ${caller.issuer} ${caller.email ?? caller.subject}`, `files: ${String(report.files)}`];
  const paths = (items: readonly string[]): string[] => (withPaths ? items.map((path) => `  ${path}`) : []);
  for (const { action, count, paths: items } of report.actions) {
    lines.push(`${action}: ${count === undefined ? "off (writes are off)" : String(count)}`, ...paths(items));
  }
  for (const { id, effect, matched, removed, paths: items } of report.restrictions) {
    lines.push(`${effect} ${id}: matched ${String(matched)}, removed ${String(removed)}`, ...paths(items));
  }
  return lines;
}
