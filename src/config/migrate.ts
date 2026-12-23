/**
 * Converts 0.1 grants to an ADR-003 rules document (R30). Pure.
 *
 * 0.1 semantics (`src/view/grants.ts`): a path is covered for a caller and
 * a tool when one of the caller's grants holding the tool matches it with an
 * allow pattern both exactly and case-folded, and no "!" pattern of any of
 * those grants matches it exactly or case-folded. Exclusions win whatever
 * the pattern order, so a path listed again after a "!" stays excluded.
 *
 * Mapping: one principal per distinct identity; each grant's allow patterns
 * become one allow naming that principal with the grant's tools; each "!"
 * pattern becomes a limit on that path keeping, for the grant's principal,
 * every action except the grant's tools and "*" for every other principal.
 * A caller several principals name keeps the intersection, so only the
 * grant's own identity loses the grant's tools there.
 */
import { parseDocument } from "yaml";

import type { Grant, PrincipalSpec, RuleSpec, RulesDocument } from "../contracts.js";
import { ACTIONS } from "../policy/rules.js";
import { hasSingleWildcard } from "../policy/selectors.js";

export type Migration =
  | { readonly ok: true; readonly rules: RulesDocument; readonly warnings: readonly string[] }
  | { readonly ok: false; readonly problems: readonly string[] };

/** The warning a load gives when it converts a 0.1 file (ADR-003, R30). */
export const CONVERTED_WARNING =
  'grants: the 0.1 grant format was converted to access rules; names that differ only by U+FE0F or Unicode normalization are one name (R62), so a converted grant also covers them; run "gummy-vault-mcp migrate-config" to rewrite the file';

const WRITES = ["create", "edit", "move", "delete"] as const;

/**
 * 0.1 wrote without `list`; access rules need `list` on every touched path
 * and `read` for edit (ADR-003 G10), so such a grant converts narrower.
 * Converting it wider would show names 0.1 hid.
 */
function narrowed(grant: Grant, index: number): string[] {
  if (grant.tools.includes("*")) return [];
  const writes = WRITES.filter((tool) => grant.tools.includes(tool));
  const missing = [
    ...(writes.length > 0 && !grant.tools.includes("list") ? ["list"] : []),
    ...(grant.tools.includes("edit") && !grant.tools.includes("read") ? ["read"] : []),
  ];
  if (missing.length === 0) return [];
  return [
    `grants[${String(index)}]: gives ${writes.join(", ")} without ${missing.join(" and ")}; access rules need list on every touched path and read for edit, so unless another grant gives them these writes are refused`,
  ];
}

/**
 * 0.1 moved only within one grant (`coversAll`); access rules need move on
 * each end from any allow (ADR-003 G7), so an identity with move in two
 * grants may now move between them.
 */
function crossGrantMoves(grants: readonly Grant[], owner: readonly string[]): string[] {
  const moving = new Map<string, number[]>();
  grants.forEach((grant, index) => {
    if (!grant.tools.includes("move") && !grant.tools.includes("*")) return;
    const id = owner[index] ?? "";
    moving.set(id, [...(moving.get(id) ?? []), index]);
  });
  return [...moving.values()]
    .filter((indexes) => indexes.length > 1)
    .map(
      (indexes) =>
        `${indexes.map((index) => `grants[${String(index)}]`).join(", ")}: 0.1 moved a file only within one grant; access rules need move on each end from any grant, so this caller may now move between them`,
    );
}

export function migrateGrants(grants: readonly Grant[]): Migration {
  const problems: string[] = [];
  const principals: Record<string, PrincipalSpec> = {};
  const byIdentity = new Map<string, string>();
  const allowsSome = new Map<string, boolean>();
  const owner = grants.map((grant, index) => {
    const key = JSON.stringify([grant.issuer, grant.subject === undefined ? "email" : "subject", grant.subject ?? grant.email]);
    let id = byIdentity.get(key);
    if (id === undefined) {
      id = `principal-${String(byIdentity.size)}`;
      byIdentity.set(key, id);
      principals[id] =
        grant.subject === undefined ? { issuer: grant.issuer, email: grant.email } : { issuer: grant.issuer, subject: grant.subject };
      allowsSome.set(id, false);
    }
    if (grant.paths.some((pattern) => !pattern.startsWith("!"))) allowsSome.set(id, true);
    grant.paths.forEach((pattern, at) => {
      const problem = unconvertible(pattern);
      if (problem !== undefined) {
        problems.push(`grants[${String(index)}].paths[${String(at)}]: ${JSON.stringify(pattern)} ${problem}`);
      }
    });
    return id;
  });
  const reported = new Set<string>();
  owner.forEach((id, index) => {
    if (allowsSome.get(id) === true || reported.has(id)) return;
    reported.add(id);
    problems.push(
      `grants[${String(index)}]: no grant for this identity allows any path, only "!" exclusions; access rules refuse such a caller before any tool runs, so it cannot be converted exactly`,
    );
  });
  if (problems.length > 0) return { ok: false, problems };

  const ids = Object.keys(principals);
  const rules: RuleSpec[] = [];
  grants.forEach((grant, index) => {
    const id = owner[index] ?? "";
    const every = grant.tools.includes("*");
    const allowed = grant.paths.filter((pattern) => !pattern.startsWith("!"));
    if (allowed.length > 0) {
      rules.push({ id: `grant-${String(index)}`, files: { path: allowed }, allow: { [id]: every ? ["*"] : [...grant.tools] } });
    }
    const kept = every ? [] : ACTIONS.filter((action) => !grant.tools.includes(action));
    grant.paths.forEach((pattern, at) => {
      if (!pattern.startsWith("!")) return;
      rules.push({
        id: `grant-${String(index)}-path-${String(at)}`,
        files: { path: [pattern.slice(1)] },
        limit: Object.fromEntries(ids.map((other) => [other, other === id ? kept : ["*"]])),
      });
    });
  });
  return {
    ok: true,
    rules: { principals, roles: {}, selectors: {}, rules },
    warnings: [...grants.flatMap(narrowed), ...crossGrantMoves(grants, owner)],
  };
}

/** Access rules compare paths after NFC and without U+FE0F; 0.1 matched the pattern as written, so such a pattern decides differently. */
function unconvertible(pattern: string): string | undefined {
  if (pattern !== pattern.normalize("NFC")) {
    return "is not in Unicode NFC; access rules normalize it, which would change what it matches, so write it in NFC";
  }
  if (pattern.includes("️")) {
    return "contains U+FE0F; access rules ignore it, which would change what it matches, so remove it";
  }
  if (pattern.startsWith("!") && hasSingleWildcard(pattern)) {
    return 'uses "?" in an exclusion, which converts to a limit, and a limit may not use "?"; write "*"';
  }
  return undefined;
}

/**
 * A 0.1 configuration file rewritten in the access rules format
 * (`migrate-config`): `grants` replaced by the converted principals and
 * rules, every other key and its comments kept, and `uploadTypes: []`
 * added when absent, since 0.1 had no uploads. `grants` must be the file's
 * validated grants.
 */
export function migrateConfigText(text: string, grants: readonly Grant[]): string {
  const migration = migrateGrants(grants);
  if (!migration.ok) throw new Error(migration.problems.join("\n"));
  const doc = parseDocument(text, { uniqueKeys: true });
  if (!doc.has("grants")) throw new Error("grants: absent; the file already uses access rules");
  doc.delete("grants");
  const { principals, rules } = migration.rules;
  doc.set("principals", principals);
  doc.set("rules", rules);
  if (!doc.has("uploadTypes")) doc.set("uploadTypes", []);
  return doc.toString();
}
