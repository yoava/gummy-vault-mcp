import ignore, { type Ignore } from "ignore";

import type { Grant, Identity, ToolName } from "../contracts.js";
import { fold } from "./fold.js";

/** The paths one caller may reach with one tool. */
export interface PathScope {
  covers(rel: string): boolean;
}

export type GrantDecision =
  | { readonly allowed: true; readonly scope: PathScope }
  | { readonly allowed: false; readonly reason: "no-grant" | "tool-not-granted" };

interface Rule {
  readonly negative: boolean;
  readonly matcher: Ignore;
}

interface Compiled {
  readonly grant: Grant;
  readonly exact: readonly Rule[];
  readonly folded: readonly Rule[];
}

/**
 * Per-identity grants (R30). Each path glob is gitignore-style and matches
 * a path or any folder above it. Exclusions win: a path that any "!" glob
 * of any of the caller's grants for the tool matches, case-sensitively or
 * after folding, is never covered, whatever the order or another grant
 * allows. Otherwise a path is covered when one grant's allow globs cover it
 * both case-sensitively and after folding, so a case variant never widens
 * access.
 */
export class Grants {
  readonly #compiled: readonly Compiled[];

  constructor(grants: readonly Grant[]) {
    this.#compiled = grants.map((grant) => ({
      grant,
      exact: grant.paths.map(compileRule),
      folded: grant.paths.map((pattern) => compileRule(fold(pattern))),
    }));
  }

  /** True when the caller holds any grant; a caller without one is refused before any tool runs. */
  has(caller: Identity): boolean {
    return this.#own(caller).length > 0;
  }

  decide(caller: Identity, tool: ToolName): GrantDecision {
    const own = this.#own(caller);
    if (own.length === 0) return { allowed: false, reason: "no-grant" };
    const withTool = own.filter(({ grant }) => grant.tools.includes(tool));
    if (withTool.length === 0) return { allowed: false, reason: "tool-not-granted" };
    return {
      allowed: true,
      scope: {
        covers: (rel) =>
          !withTool.some((compiled) => excludes(compiled, rel)) &&
          withTool.some((compiled) => allows(compiled, rel)),
      },
    };
  }

  #own(caller: Identity): readonly Compiled[] {
    return this.#compiled.filter(
      ({ grant }) => grant.issuer === caller.issuer && grant.subject === caller.subject,
    );
  }
}

/**
 * Why a grant path pattern is refused, or undefined when it is well formed.
 * A leading "!" is the only polarity marker; the matcher would read a body
 * starting with "#" as a comment or with "!" as a second negation, silently
 * dropping an exclusion, so those must be escaped as "\#" and "\!".
 */
export function patternProblem(pattern: string): string | undefined {
  const body = pattern.startsWith("!") ? pattern.slice(1) : pattern;
  if (body.trim() === "") return "must not be empty";
  // eslint-disable-next-line no-control-regex -- control characters are what this refuses
  if (/[\u0000-\u001f\u007f\ufeff]/u.test(pattern)) return "must not contain control characters or a byte order mark";
  if (body.startsWith("#")) return 'must not start with "#"; escape a literal one as "\\#"';
  if (body.startsWith("!")) return 'must not start with "!!"; escape a literal "!" as "\\!"';
  if (/(?<!\\)(?:\\\\)*\\$/u.test(body)) return "must not end with an unpaired backslash";
  if (/(?<!\\)\[:/u.test(body)) return 'must not use a "[:class:]" bracket; list the characters instead';
  if (unclosedBracket(body)) return 'must close every "[" with "]"; escape a literal one as "\\["';
  return undefined;
}

/** True when an unescaped "[" has no "]" after it, which the matcher would treat as never matching. */
function unclosedBracket(body: string): boolean {
  let open = false;
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i];
    if (char === "\\") i += 1;
    else if (char === "[" && !open) open = true;
    else if (char === "]" && open) open = false;
  }
  return open;
}

function compileRule(pattern: string): Rule {
  const problem = patternProblem(pattern);
  if (problem !== undefined) throw new Error(`grant path ${JSON.stringify(pattern)} ${problem}`);
  const negative = pattern.startsWith("!");
  return {
    negative,
    matcher: ignore({ ignorecase: false }).add(negative ? pattern.slice(1) : pattern),
  };
}

function excludes({ exact, folded }: Compiled, rel: string): boolean {
  return matchesAny(exact, rel, true) || matchesAny(folded, fold(rel), true);
}

function allows({ exact, folded }: Compiled, rel: string): boolean {
  return matchesAny(exact, rel, false) && matchesAny(folded, fold(rel), false);
}

/** True when a rule of the given polarity matches; a matcher error counts as an exclusion match, never an allow. */
function matchesAny(rules: readonly Rule[], rel: string, negative: boolean): boolean {
  for (const rule of rules) {
    if (rule.negative !== negative) continue;
    try {
      if (rule.matcher.ignores(rel)) return true;
    } catch {
      return negative;
    }
  }
  return false;
}
