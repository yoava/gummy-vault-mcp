/**
 * Access rules (ADR-003): principals, roles, named selectors, and
 * unordered allow, limit and deny rules, validated and evaluated. Pure: the
 * input is an already-parsed plain object, facts come from the caller.
 *
 * This module implements steps 3 to 5 of the ADR-003 algorithm. Step 1,
 * the built-in restrictions (dot segments, types outside the allowlist,
 * the trash, ciphertext on disk), is applied by the views before a
 * decision is asked for; step 2, computing facts, is `src/policy/facts`.
 */
import type { AccessDecision, AccessRules, FileFacts, Identity, ToolName } from "../contracts.js";
import { fold } from "../view/fold.js";
import { ALLOW_FORBIDDEN, at, FOLDER_WILDCARDS, isRecord, RESTRICTION_FORBIDDEN, type Selector, type SelectorKind, Selectors } from "./selectors.js";

/** Every action, in the order "*" expands to (G10). */
export const ACTIONS: readonly ToolName[] = ["list", "search", "read", "create", "edit", "move", "delete"];

/** Actions a move must not give its caller on a moved file (G7): create never overwrites, so it grants nothing there. */
export const GAINABLE: readonly ToolName[] = ACTIONS.filter((action) => action !== "create");

/** Selector kinds that read a file's content or git-crypt coverage rather than its path. */
const CONTENT_KINDS: readonly SelectorKind[] = ["property", "tag", "gitCrypt"];

type Effect = "allow" | "limit" | "deny";
const EFFECTS: readonly Effect[] = ["allow", "limit", "deny"];

interface Principal {
  readonly issuer: string;
  readonly email?: string;
  readonly subject?: string;
}

interface Entry {
  /** Principal ids the entry names: itself, or a role's members. */
  readonly principals: ReadonlySet<string>;
  readonly actions: ReadonlySet<ToolName>;
}

interface Rule {
  readonly id: string;
  readonly effect: Effect;
  readonly selector: Selector;
  readonly entries: readonly Entry[];
}

export type RulesLoad =
  | {
      readonly ok: true;
      readonly rules: AccessRules;
      readonly warnings: readonly string[];
      /** A rule uses a gitCrypt selector, so start must require the coverage probe (R9). */
      readonly usesGitCrypt: boolean;
    }
  | { readonly ok: false; readonly problems: readonly string[] };

const TOP_KEYS = ["principals", "roles", "selectors", "rules"];
const PRINCIPAL_KEYS = ["issuer", "email", "subject"];
const RULE_KEYS = ["id", "files", ...EFFECTS];

/**
 * Validates a rules configuration; refuses it naming every problem. With
 * `recorded`, the rules are an accepted state, compared and never enforced:
 * a "?" in a limit or deny, many "**" in a glob, and a glob that only its
 * invisible characters keep valid, which 0.4 accepted, do not refuse it.
 */
export function loadRules(input: unknown, recorded = false): RulesLoad {
  const problems: string[] = [];
  const warnings: string[] = [];
  if (!isRecord(input)) return { ok: false, problems: ["rules configuration: must be a mapping"] };
  for (const key of Object.keys(input)) {
    if (!TOP_KEYS.includes(key)) problems.push(`rules configuration: unknown key ${JSON.stringify(key)}`);
  }
  const principals = loadPrincipals(input.principals, problems);
  const roles = loadRoles(input.roles, principals, problems);
  const selectors = new Selectors(input.selectors, problems, recorded);
  const rules = loadRuleList(input.rules, principals, roles, selectors, problems, recorded);
  for (const rule of rules) if (rule.effect === "limit") warnOverlaps(rule, principals, warnings);
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    rules: new Rules(principals, rules),
    warnings,
    usesGitCrypt: rules.some((rule) => rule.selector.uses.has("gitCrypt")),
  };
}

function loadPrincipals(value: unknown, problems: string[]): ReadonlyMap<string, Principal> {
  const principals = new Map<string, Principal>();
  if (!isRecord(value)) {
    problems.push("principals: must be a mapping of ids to principals");
    return principals;
  }
  for (const [id, raw] of Object.entries(value)) {
    const where = at("principals", id);
    if (!isRecord(raw)) {
      problems.push(`${where}: must be a mapping with issuer and one of email or subject`);
      continue;
    }
    let ok = true;
    for (const key of Object.keys(raw)) {
      if (!PRINCIPAL_KEYS.includes(key)) {
        problems.push(`${where}: unknown key ${JSON.stringify(key)}`);
        ok = false;
      }
    }
    for (const key of PRINCIPAL_KEYS) {
      if (raw[key] !== undefined && (typeof raw[key] !== "string" || raw[key] === "")) {
        problems.push(`${at(where, key)}: must be a non-empty string`);
        ok = false;
      }
    }
    const { issuer, email, subject } = raw as { issuer?: string; email?: string; subject?: string };
    if (issuer === undefined) {
      problems.push(`${where}: needs an issuer`);
      ok = false;
    }
    if ((email === undefined) === (subject === undefined)) {
      problems.push(`${where}: needs exactly one of email or subject`);
      ok = false;
    }
    if (ok && issuer !== undefined) {
      principals.set(id, email !== undefined ? { issuer, email } : { issuer, subject: subject ?? "" });
    } else {
      // Still known as an id, so later references do not add spurious problems.
      principals.set(id, { issuer: "" });
    }
  }
  return principals;
}

function loadRoles(
  value: unknown,
  principals: ReadonlyMap<string, Principal>,
  problems: string[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const roles = new Map<string, ReadonlySet<string>>();
  if (value === undefined) return roles;
  if (!isRecord(value)) {
    problems.push("roles: must be a mapping of ids to lists of principals");
    return roles;
  }
  for (const [id, raw] of Object.entries(value)) {
    const where = at("roles", id);
    if (principals.has(id)) problems.push(`${where}: ${JSON.stringify(id)} is also a principal id`);
    const members = new Set<string>();
    if (!Array.isArray(raw)) {
      problems.push(`${where}: must be a list of principal ids`);
    } else {
      raw.forEach((member, index) => {
        if (typeof member === "string" && principals.has(member)) members.add(member);
        else problems.push(`${at(where, index)}: unknown principal ${JSON.stringify(member)}`);
      });
    }
    roles.set(id, members);
  }
  return roles;
}

function loadRuleList(
  value: unknown,
  principals: ReadonlyMap<string, Principal>,
  roles: ReadonlyMap<string, ReadonlySet<string>>,
  selectors: Selectors,
  problems: string[],
  recorded: boolean,
): readonly Rule[] {
  if (!Array.isArray(value)) {
    problems.push("rules: must be a list of rules");
    return [];
  }
  const rules: Rule[] = [];
  const ids = new Set<string>();
  value.forEach((raw, index) => {
    const where = at("rules", index);
    if (!isRecord(raw)) {
      problems.push(`${where}: must be a mapping with id, files, and one of allow, limit or deny`);
      return;
    }
    let ok = true;
    for (const key of Object.keys(raw)) {
      if (!RULE_KEYS.includes(key)) {
        problems.push(`${where}: unknown key ${JSON.stringify(key)}`);
        ok = false;
      }
    }
    const id = raw.id;
    if (typeof id !== "string" || id === "") {
      problems.push(`${at(where, "id")}: must be a non-empty string`);
      ok = false;
    } else if (ids.has(id)) {
      problems.push(`${at(where, "id")}: duplicate rule id ${JSON.stringify(id)}`);
      ok = false;
    } else {
      ids.add(id);
    }
    const effects = EFFECTS.filter((effect) => raw[effect] !== undefined);
    if (effects.length !== 1) {
      problems.push(`${where}: needs exactly one of allow, limit or deny`);
      ok = false;
    }
    const selector = raw.files === undefined ? undefined : selectors.parse(raw.files, at(where, "files"));
    if (raw.files === undefined) problems.push(`${where}: needs files`);
    if (selector === undefined) ok = false;
    const effect = effects[0];
    if (effect === "allow" && selector !== undefined) {
      const forbidden = ALLOW_FORBIDDEN.filter((kind) => selector.uses.has(kind));
      if (forbidden.length > 0) {
        problems.push(
          `${at(where, "files")}: an allow may use only path, name and extension, without not; found ${forbidden.join(", ")}`,
        );
        ok = false;
      }
    }
    if (!recorded && selector?.uses.has("**") === true) {
      problems.push(
        `${at(where, "files")}: a path glob must not have more than ${String(FOLDER_WILDCARDS)} "**", through named selectors too: each makes a decision several times slower; write fewer, or name the folders`,
      );
      ok = false;
    }
    if (!recorded && effect !== undefined && effect !== "allow" && selector !== undefined && RESTRICTION_FORBIDDEN.some((kind) => selector.uses.has(kind))) {
      problems.push(
        `${at(where, "files")}: a ${effect} must not use "?" in a path or name glob, through named selectors too: it matches one UTF-16 code unit, so it misses an emoji; use "*", which matches more and so restricts more, or less under "not"`,
      );
      ok = false;
    }
    const entries = effects.map((e) => loadEntries(e, raw[e], at(where, e), principals, roles, problems));
    const loaded = entries[0];
    if (loaded === undefined) ok = false;
    if (ok && typeof id === "string" && effect !== undefined && selector !== undefined && loaded !== undefined) {
      rules.push({ id, effect, selector, entries: loaded });
    }
  });
  return rules;
}

/**
 * An allow or deny with no entry, or an entry with no action, grants or
 * removes nothing and is refused; in a limit both keep their meaning (keep
 * nothing).
 */
function loadEntries(
  effect: Effect,
  value: unknown,
  where: string,
  principals: ReadonlyMap<string, Principal>,
  roles: ReadonlyMap<string, ReadonlySet<string>>,
  problems: string[],
): readonly Entry[] | undefined {
  if (!isRecord(value)) {
    problems.push(`${where}: must be a mapping of principal or role ids to action lists`);
    return undefined;
  }
  const entries: Entry[] = [];
  let ok = true;
  if (effect !== "limit" && Object.keys(value).length === 0) {
    problems.push(`${where}: must name at least one principal or role; an empty ${effect} does nothing`);
    ok = false;
  }
  for (const [ref, raw] of Object.entries(value)) {
    const inner = at(where, ref);
    const members = principals.has(ref) ? new Set([ref]) : roles.get(ref);
    if (members === undefined) {
      problems.push(`${inner}: unknown principal or role ${JSON.stringify(ref)}`);
      ok = false;
    }
    const actions = loadActions(raw, inner, problems);
    if (actions === undefined) ok = false;
    else if (effect !== "limit" && actions.size === 0) {
      problems.push(`${inner}: must list at least one action; an empty list ${effect === "allow" ? "grants" : "removes"} nothing`);
      ok = false;
    }
    if (members !== undefined && actions !== undefined) entries.push({ principals: members, actions });
  }
  return ok ? entries : undefined;
}

function loadActions(value: unknown, where: string, problems: string[]): ReadonlySet<ToolName> | undefined {
  if (!Array.isArray(value)) {
    problems.push(`${where}: must be a list of actions`);
    return undefined;
  }
  const actions = new Set<ToolName>();
  const before = problems.length;
  value.forEach((action, index) => {
    if (action === "*") for (const each of ACTIONS) actions.add(each);
    else if ((ACTIONS as readonly unknown[]).includes(action)) actions.add(action as ToolName);
    else {
      problems.push(`${at(where, index)}: unknown action ${JSON.stringify(action)}; expected "*" or ${ACTIONS.join(", ")}`);
    }
  });
  return problems.length > before ? undefined : actions;
}

/** A principal named by several entries of one limit keeps only their intersection (ADR-003). */
function warnOverlaps(rule: Rule, principals: ReadonlyMap<string, Principal>, warnings: string[]): void {
  for (const id of principals.keys()) {
    const count = rule.entries.filter((entry) => entry.principals.has(id)).length;
    if (count > 1) {
      warnings.push(
        `limit ${JSON.stringify(rule.id)}: principal ${JSON.stringify(id)} matches ${String(count)} entries and keeps only the actions common to all of them`,
      );
    }
  }
}

/**
 * True when the principal names the caller by subject, or by the token's
 * email claim. `wide` (limits and denies) compares the whole address
 * case-insensitively, so a case variant of a token's email cannot escape a
 * restriction; an allow, and whether a limit names the caller at all,
 * compare it exactly. Subjects compare exactly.
 */
function names(principal: Principal, caller: Identity, wide: boolean): boolean {
  if (principal.issuer !== caller.issuer) return false;
  if (principal.subject !== undefined) return principal.subject === caller.subject;
  if (caller.email === undefined || principal.email === undefined) return false;
  return wide ? fold(principal.email) === fold(caller.email) : principal.email === caller.email;
}

/** Rule ids in code-unit order, so a decision never depends on rule order. */
function sorted(ids: readonly string[]): readonly string[] {
  return [...ids].sort();
}

class Rules implements AccessRules {
  readonly #principals: ReadonlyMap<string, Principal>;
  readonly #allows: readonly Rule[];
  readonly #restrictions: readonly Rule[];
  /** Restrictions whose selectors read no content facts. */
  readonly #pathRestrictions: readonly Rule[];
  readonly needsContent: boolean;
  readonly propertyKeys: ReadonlySet<string>;

  constructor(principals: ReadonlyMap<string, Principal>, rules: readonly Rule[]) {
    this.#principals = principals;
    this.#allows = rules.filter((rule) => rule.effect === "allow");
    this.#restrictions = rules.filter((rule) => rule.effect !== "allow");
    const readsContent = (rule: Rule): boolean => CONTENT_KINDS.some((kind) => rule.selector.uses.has(kind));
    this.#pathRestrictions = this.#restrictions.filter((rule) => !readsContent(rule));
    this.needsContent = rules.some(readsContent);
    this.propertyKeys = new Set(rules.flatMap((rule) => [...(rule.selector.properties ?? [])]));
  }

  /** A caller no allow names can do nothing, so it is refused before any tool runs. */
  known(caller: Identity): boolean {
    const own = this.#own(caller, false);
    return this.#allows.some((rule) => naming(rule, own).length > 0);
  }

  grantsAction(caller: Identity, action: ToolName): boolean {
    const own = this.#own(caller, false);
    return this.#allows.some((rule) => naming(rule, own).some((entry) => entry.actions.has(action)));
  }

  decide(caller: Identity, action: ToolName, facts: FileFacts): AccessDecision {
    const own = this.#own(caller, false);
    const granting = this.#allows
      .filter((rule) => rule.selector.match(facts, false) === true)
      .filter((rule) => naming(rule, own).some((entry) => entry.actions.has(action)))
      .map((rule) => rule.id);
    if (granting.length === 0) return { allowed: false, rules: [], reason: "no-allow" };
    return this.#veto(this.#restrictions, caller, action, facts) ?? { allowed: true, rules: sorted(granting) };
  }

  pathVeto(caller: Identity, action: ToolName, facts: FileFacts): AccessDecision | undefined {
    return this.#veto(this.#pathRestrictions, caller, action, facts);
  }

  /** The denial by those of `restrictions` that match and remove the action, or undefined when none does. */
  #veto(restrictions: readonly Rule[], caller: Identity, action: ToolName, facts: FileFacts): AccessDecision | undefined {
    const exact = this.#own(caller, false);
    const restricted = this.#own(caller, true);
    const vetoes = restrictions
      .filter((rule) => rule.selector.match(facts, true) !== false)
      .filter((rule) => removes(rule, naming(rule, exact).length > 0, naming(rule, restricted), action));
    if (vetoes.length === 0) return undefined;
    return {
      allowed: false,
      rules: sorted(vetoes.map((rule) => rule.id)),
      reason: vetoes.some((rule) => rule.effect === "deny") ? "deny" : "limit",
    };
  }

  restrictions(facts: FileFacts): readonly string[] {
    return sorted(this.#restrictions.filter((rule) => rule.selector.match(facts, true) !== false).map((rule) => rule.id));
  }

  /** Ids of every principal naming the caller; `wide` for limits and denies. */
  #own(caller: Identity, wide: boolean): ReadonlySet<string> {
    const own = new Set<string>();
    for (const [id, principal] of this.#principals) if (names(principal, caller, wide)) own.add(id);
    return own;
  }
}

function naming(rule: Rule, own: ReadonlySet<string>): readonly Entry[] {
  return rule.entries.filter((entry) => [...entry.principals].some((id) => own.has(id)));
}

/**
 * A deny removes what the entries naming the caller widely list. A limit
 * keeps nothing unless an entry names the caller exactly (`named`), then
 * the intersection of the entries naming it widely: a folded email match
 * may only narrow, never keep an action for a principal no entry names.
 */
function removes(rule: Rule, named: boolean, entries: readonly Entry[], action: ToolName): boolean {
  if (rule.effect === "deny") return entries.some((entry) => entry.actions.has(action));
  return !named || !entries.every((entry) => entry.actions.has(action));
}
