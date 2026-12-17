import type { Audit, Config, Tools } from "./contracts.js";
import { openFileAudit } from "./audit/file-audit.js";
import { createAccessAuthenticator, type Authenticate } from "./auth/access.js";
import { loadConfig } from "./config/config.js";
import { dryRun, type DryRunReport } from "./dryrun/dryrun.js";
import { FactStore } from "./policy/facts.js";
import { isTextPath, mediaTypeOf, TypeVault } from "./policy/vault.js";
import { LinuxResolver } from "./resolver/resolver.js";
import { createTools } from "./view/tools.js";
import { LinuxWriter } from "./write/writer.js";

/** A component holding open handles until closed. */
export interface Closable {
  close(): Promise<void>;
}

/** Builds each component the CLI runs from the configuration. */
export interface Wiring {
  loadConfig(file: string): Promise<Config>;
  audit(config: Config): Promise<Audit & Closable>;
  /** The caller view over the vault; holds the pinned root open until closed. With writes on, fails without a no-replace mv. */
  tools(config: Config, audit: Audit): Promise<{ readonly tools: Tools } & Closable>;
  authenticate(config: Config): Authenticate;
  dryRun(config: Config): Promise<DryRunReport>;
}

/** The release components. */
export const wiring: Wiring = {
  loadConfig,
  audit: (config) =>
    openFileAudit({ file: config.audit.file, keyFile: config.audit.keyFile, root: config.root }),
  tools: async (config, audit) => {
    const resolver = await LinuxResolver.create(config.root);
    let writer: LinuxWriter | undefined;
    const close = async (): Promise<void> => {
      await writer?.close();
      await resolver.close();
    };
    try {
      const textPath = (rel: string): boolean => isTextPath(config.types, rel);
      const mediaType = (rel: string): string | undefined => mediaTypeOf(config.types, rel);
      const facts = new FactStore({ root: config.root, maxContentBytes: config.bounds.fileBytes });
      // A rule over git-crypt coverage needs a working probe (ADR-003, R9).
      if (config.usesGitCrypt) {
        const problem = await facts.probe();
        if (problem !== undefined) throw new Error(`git-crypt coverage probe failed: ${problem}`);
      }
      if (config.writes) writer = await LinuxWriter.create(config.root);
      const tools = createTools({
        vault: new TypeVault(config, resolver),
        audit,
        access: config.access,
        facts,
        bounds: config.bounds,
        searchable: textPath,
        ...(writer === undefined ? {} : { writes: { writer, textPath, mediaType } }),
      });
      return { tools, close };
    } catch (error) {
      await close();
      throw error;
    }
  },
  authenticate: (config) =>
    createAccessAuthenticator({
      teamDomain: config.cloudflare.teamDomain,
      audience: config.cloudflare.audience,
    }),
  dryRun: (config) => dryRun(config),
};
