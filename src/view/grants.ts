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
 * a path or any folder above it; the last glob to match decides, and a
 * "!" glob always subtracts, also beneath a folder an earlier glob granted
 * (unlike gitignore, where a negation cannot re-include under an excluded
 * folder, which here would silently widen a grant). A path is covered only
 * when the globs cover it both case-sensitively and after folding, so
 * neither a case variant nor a folded negation widens access.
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
      scope: { covers: (rel) => withTool.some((compiled) => covers(compiled, rel)) },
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
  if (body.startsWith("#")) return 'must not start with "#"; escape a literal one as "\\#"';
  if (body.startsWith("!")) return 'must not start with "!!"; escape a literal "!" as "\\!"';
  return undefined;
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

function covers({ exact, folded }: Compiled, rel: string): boolean {
  return decide(exact, rel) && decide(folded, fold(rel));
}

function decide(rules: readonly Rule[], rel: string): boolean {
  let covered = false;
  for (const { negative, matcher } of rules) {
    try {
      if (matcher.ignores(rel)) covered = !negative;
    } catch {
      return false;
    }
  }
  return covered;
}
