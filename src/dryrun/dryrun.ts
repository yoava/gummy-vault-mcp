import type { Config, RuleType } from "../contracts.js";
import { TypeVault } from "../policy/vault.js";
import { LinuxResolver, type StatusResolver } from "../resolver/resolver.js";
import { isCiphertext } from "../view/access.js";

/** Dry-run result (R16): servable paths by name, denied files only as counts. */
export interface DryRunReport {
  readonly servable: readonly string[];
  readonly denied: Readonly<Partial<Record<RuleType, number>>>;
}

/**
 * Judges every entry beneath the root exactly as a read would, without
 * naming a denied file. Dot folders are entered only to count their files.
 */
export async function dryRun(config: Config, resolver?: StatusResolver): Promise<DryRunReport> {
  const owned = resolver === undefined ? await LinuxResolver.create(config.root) : undefined;
  const source = resolver ?? owned;
  if (source === undefined) throw new Error("no resolver");
  try {
    const vault = new TypeVault(config, source);
    const servable: string[] = [];
    const denied: Partial<Record<RuleType, number>> = {};
    const deny = (rule: RuleType): void => {
      denied[rule] = (denied[rule] ?? 0) + 1;
    };
    for await (const entry of source.entries(() => true)) {
      const rule = vault.pathRule(entry.rel);
      if (rule !== undefined) {
        deny(rule);
      } else if (entry.kind === "special") {
        deny("special");
      } else {
        const verdict = await vault.get(entry.rel, config.bounds.fileBytes);
        // A read refuses git-crypt ciphertext under any rules (ADR-003 AC-7).
        if (verdict.servable && isCiphertext(verdict.bytes)) deny("git-crypt");
        else if (verdict.servable) servable.push(entry.rel);
        else if (verdict.rule !== "missing") deny(verdict.rule);
      }
    }
    return { servable, denied };
  } finally {
    await owned?.close();
  }
}
