/**
 * Structural widenings between two accepted configurations (ADR-003 "Change
 * safety", R64): the access rules and the settings that widen what callers
 * reach. Pure. Both rule documents must have loaded (`loadRules`).
 *
 * Rules are matched by id and selectors compared after normalization
 * (names resolved, lists sorted, NFC, tags folded, extensions in their
 * exact form). Limits and denies are compared per caller, so a change
 * reports only when some caller keeps more: a caller is an identity the
 * principals of either document can name, alone or as a subject and email
 * pair (a limit keeps the intersection of every entry naming any of the
 * caller's principals). As in `rules.ts`, allows name a caller's email
 * exactly and limits and denies case-folded. Callers no allow names in the
 * new document can do nothing and are skipped.
 */
import { createHash } from "node:crypto";

import type { PrincipalSpec, RuleSpec, RulesDocument, ToolName } from "../contracts.js";
import { fold } from "../view/fold.js";
import { ACTIONS } from "./rules.js";
import { exactForm } from "./selectors.js";

export type WideningKind =
  | "principal-changed"
  | "role-member-added"
  | "role-member-removed"
  | "allow-added"
  | "allow-selector-changed"
  | "allow-entry-added"
  | "allow-action-added"
  | "limit-removed"
  | "limit-selector-changed"
  | "limit-entry-added"
  | "limit-entry-removed"
  | "limit-action-added"
  | "deny-removed"
  | "deny-selector-changed"
  | "deny-entry-removed"
  | "deny-action-removed"
  | "writes-enabled"
  | "root-changed"
  | "type-added"
  | "type-changed"
  | "upload-type-added"
  | "file-bytes-raised"
  | "upload-bytes-raised"
  | "response-bytes-raised"
  | "request-bytes-raised"
  | "origin-added"
  | "team-domain-changed"
  | "audience-changed";

export interface Widening {
  readonly kind: WideningKind;
  /** One line: the kind, the rule or principal, and per caller the actions gained. */
  readonly text: string;
}

export interface RulesDiff {
  /** Sorted by text. */
  readonly widenings: readonly Widening[];
  /** sha256 hex of the canonical JSON of the widenings and both normalized documents: the `ack` accepting them. */
  readonly hash: string;
}

/**
 * What a start accepts and `diff` compares (R64): the access rules and the
 * settings whose change widens what callers reach.
 */
export interface AcceptedConfig extends RulesDocument {
  readonly writes: boolean;
  readonly root: string;
  readonly types: Readonly<Record<string, string>>;
  /** The effective upload set, `uploadExtensions(types, uploadTypes)`, sorted. */
  readonly uploads: readonly string[];
  /** `bounds.fileBytes`: a larger bound serves files it refused. */
  readonly fileBytes: number;
  /** The effective upload bound, the smaller of `uploadBytes` and `fileBytes`. */
  readonly uploadBytes: number;
  /** `bounds.responseBytes`: a larger bound serves reads it refused. */
  readonly responseBytes: number;
  /** `bounds.requestBytes`: a larger bound admits uploads it refused. */
  readonly requestBytes: number;
  /** `http.origins`, sorted: each admits browser requests from that origin. */
  readonly origins: readonly string[];
  readonly cloudflare: { readonly teamDomain: string; readonly audience: string };
}

/** The baseline when nothing was accepted yet: every allow and every setting is new. */
export const EMPTY_CONFIG: AcceptedConfig = {
  principals: {},
  roles: {},
  selectors: {},
  rules: [],
  writes: false,
  root: "",
  types: {},
  uploads: [],
  fileBytes: 0,
  uploadBytes: 0,
  responseBytes: 0,
  requestBytes: 0,
  origins: [],
  cloudflare: { teamDomain: "", audience: "" },
};

type Effect = "allow" | "limit" | "deny";

interface Rule {
  readonly effect: Effect;
  /** Canonical JSON of the normalized selector with names resolved. */
  readonly selector: string;
  readonly entries: ReadonlyMap<string, ReadonlySet<ToolName>>;
}

interface Model {
  readonly principals: ReadonlyMap<string, PrincipalSpec>;
  readonly roles: ReadonlyMap<string, ReadonlySet<string>>;
  readonly rules: ReadonlyMap<string, Rule>;
  /** Principal ids by issuer, then by subject, exact email or folded email: `own` without a scan. */
  readonly index: ReadonlyMap<string, Identities>;
}

interface Identities {
  readonly subjects: Map<string, string[]>;
  readonly emails: Map<string, string[]>;
  readonly folded: Map<string, string[]>;
}

interface Caller {
  readonly issuer: string;
  readonly subject?: string;
  readonly email?: string;
}

/** Every widening of the rules and settings from `before` to `after`, and the hash that acknowledges them. */
export function diffConfigs(before: AcceptedConfig, after: AcceptedConfig): RulesDiff {
  return result([...ruleWidenings(before, after), ...settingWidenings(before, after)], normalizeConfig(before), normalizeConfig(after));
}

/** Every structural widening of the rules from `before` to `after`, and the hash that acknowledges them. */
export function diffRules(before: RulesDocument, after: RulesDocument): RulesDiff {
  return result(ruleWidenings(before, after), normalizeRules(before), normalizeRules(after));
}

/** Deduplicated, sorted widenings and the hash binding them to both documents. */
function result(found: readonly Widening[], before: unknown, after: unknown): RulesDiff {
  const widenings = [...new Map(found.map((w) => [w.text, w])).values()].sort((a, b) => compare(a.text, b.text));
  const hash = createHash("sha256").update(canonicalJson({ widenings, before, after })).digest("hex");
  return { widenings, hash };
}

function widening(kind: WideningKind, text: string): Widening {
  return { kind, text: `${kind}: ${text}` };
}

/**
 * Writes turned on, any root, team domain or audience change, a type added
 * or served as another media type, an extension newly uploadable, a raised
 * file, upload, response or request bound, an origin added. The other
 * bounds cap cost, not what a caller reaches, and are not compared.
 */
function settingWidenings(before: AcceptedConfig, after: AcceptedConfig): readonly Widening[] {
  const found: Widening[] = [];
  if (!before.writes && after.writes) found.push(widening("writes-enabled", "writes turned on"));
  if (before.root !== after.root) found.push(widening("root-changed", `root ${q(before.root)} is now ${q(after.root)}`));
  for (const [extension, type] of Object.entries(after.types)) {
    const was = Object.hasOwn(before.types, extension) ? before.types[extension] : undefined;
    if (was === undefined) found.push(widening("type-added", `type ${q(extension)} served as ${type}`));
    else if (was !== type) found.push(widening("type-changed", `type ${q(extension)} served as ${type}, was ${was}`));
  }
  const uploadable = new Set(before.uploads);
  for (const extension of after.uploads) {
    if (!uploadable.has(extension)) found.push(widening("upload-type-added", `type ${q(extension)} uploadable from bytes`));
  }
  if (after.fileBytes > before.fileBytes) {
    found.push(widening("file-bytes-raised", `fileBytes ${String(before.fileBytes)} is now ${String(after.fileBytes)}`));
  }
  if (after.uploadBytes > before.uploadBytes) {
    found.push(widening("upload-bytes-raised", `the upload bound ${String(before.uploadBytes)} is now ${String(after.uploadBytes)}`));
  }
  if (after.responseBytes > before.responseBytes) {
    found.push(widening("response-bytes-raised", `responseBytes ${String(before.responseBytes)} is now ${String(after.responseBytes)}`));
  }
  if (after.requestBytes > before.requestBytes) {
    found.push(widening("request-bytes-raised", `requestBytes ${String(before.requestBytes)} is now ${String(after.requestBytes)}`));
  }
  const admitted = new Set(before.origins);
  for (const origin of after.origins) {
    if (!admitted.has(origin)) found.push(widening("origin-added", `origin ${q(origin)} admitted`));
  }
  const { teamDomain, audience } = before.cloudflare;
  if (teamDomain !== after.cloudflare.teamDomain) {
    found.push(widening("team-domain-changed", `cloudflare.teamDomain ${q(teamDomain)} is now ${q(after.cloudflare.teamDomain)}`));
  }
  if (audience !== after.cloudflare.audience) {
    found.push(widening("audience-changed", `cloudflare.audience ${q(audience)} is now ${q(after.cloudflare.audience)}`));
  }
  return found;
}

function ruleWidenings(before: RulesDocument, after: RulesDocument): readonly Widening[] {
  const old = model(before);
  const now = model(after);
  const found: Widening[] = [];
  const add = (kind: WideningKind, text: string): void => {
    found.push(widening(kind, text));
  };
  for (const [id, spec] of now.principals) {
    const was = old.principals.get(id);
    if (was !== undefined && canonicalJson(was) !== canonicalJson(spec)) add("principal-changed", `principal ${q(id)} identity changed`);
  }
  for (const [id, rule] of old.rules) {
    if (rule.effect === "allow") continue;
    const next = now.rules.get(id);
    if (next?.effect !== rule.effect) add(`${rule.effect}-removed`, `${rule.effect} ${q(id)} removed`);
    else if (next.selector !== rule.selector) add(`${rule.effect}-selector-changed`, `${rule.effect} ${q(id)} selector changed`);
  }
  const gained = new Map<string, ReadonlySet<ToolName>>();
  for (const caller of callers(old, now)) {
    const ownNew = own(now, caller);
    if (!known(now, ownNew.exact)) continue;
    const ownOld = own(old, caller);
    const parts = [
      ...(caller.subject === undefined ? [] : [`subject:${caller.subject}`]),
      ...(caller.email === undefined ? [] : [`email:${caller.email}`]),
    ];
    const label = (effect: Effect): string => {
      const ids = [...(effect === "allow" ? ownNew.exact : ownNew.wide)].sort().join("+");
      return caller.subject !== undefined && caller.email !== undefined
        ? `${ids} as one caller with subject ${q(caller.subject)} and email ${q(caller.email)}`
        : ids;
    };
    for (const change of changes(old, now, ownOld, ownNew)) {
      const key = (part: string): string => JSON.stringify([change.rule, caller.issuer, part]);
      let actions = change.actions;
      if (parts.length === 2) {
        // A pair reports only what neither of its halves already reports.
        const halves = parts.flatMap((part) => [...(gained.get(key(part)) ?? [])]);
        actions = new Set([...actions].filter((action) => !halves.includes(action)));
      } else {
        gained.set(key(parts[0] ?? ""), actions);
      }
      if (actions.size === 0) continue;
      const effect = (now.rules.get(change.rule) ?? old.rules.get(change.rule))?.effect ?? "allow";
      const verb = { allow: "grants", limit: "now keeps", deny: "no longer removes" }[effect];
      add(change.kind, `${effect} ${q(change.rule)} ${verb} ${ordered(actions).join(", ")} for ${label(effect)}`);
    }
  }
  return found;
}

interface Change {
  readonly rule: string;
  readonly kind: WideningKind;
  readonly actions: ReadonlySet<ToolName>;
}

/** What one caller gains, rule by rule: allows name it by `exact`, limits and denies by `wide`. */
function changes(old: Model, now: Model, ownOld: Own, ownNew: Own): readonly Change[] {
  const out: Change[] = [];
  for (const [id, rule] of now.rules) {
    if (rule.effect !== "allow") continue;
    const actions = union(rule, naming(now, rule, ownNew.exact));
    if (actions.size === 0) continue;
    const was = old.rules.get(id);
    if (was?.effect !== "allow") out.push({ rule: id, kind: "allow-added", actions });
    else if (was.selector !== rule.selector) out.push({ rule: id, kind: "allow-selector-changed", actions });
    else {
      const before = union(was, naming(old, was, ownOld.exact));
      const kind = cause(old, now, was, rule, ownOld.exact, ownNew.exact, "allow");
      out.push({ rule: id, kind, actions: minus(actions, before) });
    }
  }
  for (const [id, was] of old.rules) {
    const rule = now.rules.get(id);
    if (was.effect === "allow" || rule?.effect !== was.effect || rule.selector !== was.selector) continue;
    const kind = cause(old, now, was, rule, ownOld.wide, ownNew.wide, was.effect);
    const refsOld = naming(old, was, ownOld.wide);
    const refsNew = naming(now, rule, ownNew.wide);
    const actions =
      was.effect === "limit"
        ? minus(kept(rule, refsNew, naming(now, rule, ownNew.exact)), kept(was, refsOld, naming(old, was, ownOld.exact)))
        : minus(union(was, refsOld), union(rule, refsNew));
    out.push({ rule: id, kind, actions });
  }
  return out;
}

/** Names the structural change behind a caller's gain: the refs naming the caller, then their actions. */
function cause(
  old: Model,
  now: Model,
  was: Rule,
  rule: Rule,
  ownOld: ReadonlySet<string>,
  ownNew: ReadonlySet<string>,
  effect: Effect,
): WideningKind {
  const refsOld = naming(old, was, ownOld);
  const refsNew = naming(now, rule, ownNew);
  const added = refsNew.filter((ref) => !refsOld.includes(ref));
  const removed = refsOld.filter((ref) => !refsNew.includes(ref));
  if (effect !== "deny" && added.length > 0) {
    if (added.some((ref) => !was.entries.has(ref))) return `${effect}-entry-added`;
    return added.some((ref) => now.roles.has(ref)) ? "role-member-added" : "principal-changed";
  }
  if (effect !== "allow" && removed.length > 0) {
    if (removed.some((ref) => !rule.entries.has(ref))) return `${effect}-entry-removed`;
    return removed.some((ref) => old.roles.has(ref)) ? "role-member-removed" : "principal-changed";
  }
  return effect === "deny" ? "deny-action-removed" : `${effect}-action-added`;
}

/** The entry refs of a rule that name any of these principals. */
function naming(m: Model, rule: Rule, ownIds: ReadonlySet<string>): readonly string[] {
  return [...rule.entries.keys()].filter((ref) => [...members(m, ref)].some((id) => ownIds.has(id)));
}

function members(m: Model, ref: string): ReadonlySet<string> {
  return m.principals.has(ref) ? new Set([ref]) : (m.roles.get(ref) ?? new Set());
}

function union(rule: Rule, refs: readonly string[]): ReadonlySet<ToolName> {
  return new Set(refs.flatMap((ref) => [...(rule.entries.get(ref) ?? [])]));
}

/**
 * A limit keeps nothing unless an entry names the caller exactly (`exact`),
 * then the intersection of the entries naming it widely (`refs`), as
 * `AccessRules` decides.
 */
function kept(rule: Rule, refs: readonly string[], exact: readonly string[]): ReadonlySet<ToolName> {
  if (exact.length === 0 || refs.length === 0) return new Set();
  return new Set(ACTIONS.filter((action) => refs.every((ref) => rule.entries.get(ref)?.has(action) === true)));
}

function minus(a: ReadonlySet<ToolName>, b: ReadonlySet<ToolName>): ReadonlySet<ToolName> {
  return new Set([...a].filter((action) => !b.has(action)));
}

function ordered(actions: ReadonlySet<ToolName>): readonly ToolName[] {
  return ACTIONS.filter((action) => actions.has(action));
}

/** Whether any allow names one of these principals (`AccessRules.known`). */
function known(m: Model, ownIds: ReadonlySet<string>): boolean {
  return [...m.rules.values()].some((rule) => rule.effect === "allow" && naming(m, rule, ownIds).length > 0);
}

/** The principal ids naming a caller: `exact` as allows name it, `wide` (email case-folded) as limits and denies do. */
interface Own {
  readonly exact: ReadonlySet<string>;
  readonly wide: ReadonlySet<string>;
}

function own(m: Model, caller: Caller): Own {
  const found = m.index.get(caller.issuer);
  const bySubject = caller.subject === undefined ? [] : (found?.subjects.get(caller.subject) ?? []);
  const byEmail = caller.email === undefined ? [] : (found?.emails.get(caller.email) ?? []);
  const byFolded = caller.email === undefined ? [] : (found?.folded.get(fold(caller.email)) ?? []);
  return { exact: new Set([...bySubject, ...byEmail]), wide: new Set([...bySubject, ...byFolded]) };
}

function indexOf(principals: ReadonlyMap<string, PrincipalSpec>): ReadonlyMap<string, Identities> {
  const index = new Map<string, Identities>();
  const push = (map: Map<string, string[]>, key: string, id: string): void => {
    map.set(key, [...(map.get(key) ?? []), id]);
  };
  for (const [id, spec] of principals) {
    let entry = index.get(spec.issuer);
    if (entry === undefined) {
      entry = { subjects: new Map(), emails: new Map(), folded: new Map() };
      index.set(spec.issuer, entry);
    }
    if (spec.subject !== undefined) push(entry.subjects, spec.subject, id);
    else {
      push(entry.emails, spec.email, id);
      push(entry.folded, fold(spec.email), id);
    }
  }
  return index;
}

/**
 * Each subject and each email as spelled alone, then every subject and email
 * pair of one issuer; singles come first. A spelling no principal uses names
 * no allow, so these are every caller that can act.
 */
function callers(...models: readonly Model[]): readonly Caller[] {
  const byIssuer = new Map<string, { subjects: Set<string>; emails: Set<string> }>();
  for (const m of models) {
    for (const spec of m.principals.values()) {
      let entry = byIssuer.get(spec.issuer);
      if (entry === undefined) {
        entry = { subjects: new Set(), emails: new Set() };
        byIssuer.set(spec.issuer, entry);
      }
      if (spec.subject !== undefined) entry.subjects.add(spec.subject);
      else entry.emails.add(spec.email);
    }
  }
  const singles: Caller[] = [];
  const pairs: Caller[] = [];
  for (const [issuer, { subjects, emails }] of byIssuer) {
    for (const subject of subjects) singles.push({ issuer, subject });
    for (const email of emails) singles.push({ issuer, email });
    for (const subject of subjects) for (const email of emails) pairs.push({ issuer, subject, email });
  }
  return [...singles, ...pairs];
}

function model(doc: RulesDocument): Model {
  const principals = new Map(Object.entries(doc.principals));
  const roles = new Map(Object.entries(doc.roles).map(([id, list]) => [id, new Set(list)]));
  const rules = new Map<string, Rule>();
  const inlined = new Map<string, unknown>();
  for (const spec of doc.rules) {
    const effect = effectOf(spec);
    const entries = new Map(
      Object.entries(spec[effect] ?? {}).map(([ref, actions]) => [ref, new Set(expand(actions))] as const),
    );
    rules.set(spec.id, { effect, selector: canonicalJson(normalizeSelector(spec.files, doc.selectors, [], inlined)), entries });
  }
  return { principals, roles, rules, index: indexOf(principals) };
}

function effectOf(spec: RuleSpec): Effect {
  if (spec.allow !== undefined) return "allow";
  return spec.limit !== undefined ? "limit" : "deny";
}

function expand(actions: readonly string[]): readonly ToolName[] {
  return actions.includes("*") ? ACTIONS : ACTIONS.filter((action) => actions.includes(action));
}

/** The accepted configuration in canonical form: `normalizeRules` and the settings. */
export function normalizeConfig(doc: AcceptedConfig): AcceptedConfig {
  return {
    ...normalizeRules(doc),
    writes: doc.writes,
    root: doc.root,
    types: { ...doc.types },
    uploads: sortedUnique(doc.uploads),
    fileBytes: doc.fileBytes,
    uploadBytes: doc.uploadBytes,
    responseBytes: doc.responseBytes,
    requestBytes: doc.requestBytes,
    origins: sortedUnique(doc.origins),
    cloudflare: { teamDomain: doc.cloudflare.teamDomain, audience: doc.cloudflare.audience },
  };
}

/**
 * The document in canonical form: rules sorted by id, actions expanded and
 * ordered, role members and selector lists sorted. Loads and decides as
 * the input does; `diff` and the accepted state store this form.
 */
export function normalizeRules(doc: RulesDocument): RulesDocument {
  return {
    principals: doc.principals,
    roles: Object.fromEntries(Object.entries(doc.roles).map(([id, list]) => [id, sortedUnique(list)])),
    selectors: Object.fromEntries(
      Object.entries(doc.selectors).map(([name, selector]) => [name, normalizeSelector(selector, undefined, [])]),
    ),
    rules: [...doc.rules]
      .sort((a, b) => compare(a.id, b.id))
      .map((spec) => {
        const effect = effectOf(spec);
        const entries = Object.fromEntries(Object.entries(spec[effect] ?? {}).map(([ref, actions]) => [ref, [...expand(actions)]]));
        return { id: spec.id, files: normalizeSelector(spec.files, undefined, []), [effect]: entries };
      }),
  };
}

/**
 * A selector in canonical form; with `named`, names are replaced by their
 * definitions, each inlined once into `inlined`. A one-child `all` or `any`
 * and a double `not` unwrap.
 */
function normalizeSelector(
  selector: unknown,
  named: Readonly<Record<string, unknown>> | undefined,
  stack: readonly string[],
  inlined: Map<string, unknown> = new Map(),
): unknown {
  if (typeof selector === "string") {
    if (named === undefined) return selector;
    if (inlined.has(selector)) return inlined.get(selector);
    if (stack.includes(selector) || !Object.hasOwn(named, selector)) throw new Error(`selector ${q(selector)} does not resolve`);
    const result = normalizeSelector(named[selector], named, [...stack, selector], inlined);
    inlined.set(selector, result);
    return result;
  }
  if (typeof selector !== "object" || selector === null || Array.isArray(selector)) return selector;
  const [key, value] = Object.entries(selector)[0] ?? [];
  const list = (Array.isArray(value) ? value : []) as unknown[];
  const texts = list.filter((item): item is string => typeof item === "string");
  switch (key) {
    case "path":
    case "name":
      return { [key]: sortedUnique(texts.map((pattern) => pattern.normalize("NFC"))) };
    case "extension":
      // Exact form, never folded: an allow needs the exact extension, so case is meaningful.
      return { extension: sortedUnique(texts.map((item) => exactForm(item.startsWith(".") ? item.slice(1) : item))) };
    case "tag":
      return { tag: sortedUnique(texts.map((item) => fold(item.startsWith("#") ? item.slice(1) : item))) };
    case "all":
    case "any": {
      const parts = [...new Map(list.map((part) => normalizeSelector(part, named, stack, inlined)).map((part) => [canonicalJson(part), part])).entries()]
        .sort(([a], [b]) => compare(a, b))
        .map(([, part]) => part);
      return parts.length === 1 ? parts[0] : { [key]: parts };
    }
    case "not": {
      const child = normalizeSelector(value, named, stack, inlined);
      if (typeof child === "object" && child !== null && Object.keys(child).length === 1 && "not" in child) return child.not;
      return { not: child };
    }
    default:
      return selector;
  }
}

/** JSON with object keys sorted at every level. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => {
    if (typeof inner !== "object" || inner === null || Array.isArray(inner)) return inner;
    return Object.fromEntries(Object.entries(inner).sort(([a], [b]) => compare(a, b)));
  });
}

function sortedUnique(items: readonly string[]): string[] {
  return [...new Set(items)].sort(compare);
}

/** Code-unit order, independent of locale. */
function compare(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function q(text: string): string {
  return JSON.stringify(text);
}
