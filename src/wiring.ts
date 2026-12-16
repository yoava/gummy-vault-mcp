import type { Audit, Config, Tools } from "./contracts.js";
import { openFileAudit } from "./audit/file-audit.js";
import { createAccessAuthenticator, type Authenticate } from "./auth/access.js";
import { loadConfig } from "./config/config.js";
import { dryRun, type DryRunReport } from "./dryrun/dryrun.js";
import { isTextPath, TypeVault } from "./policy/vault.js";
import { LinuxResolver } from "./resolver/resolver.js";
import { createTools } from "./view/tools.js";

/** A component holding open handles until closed. */
export interface Closable {
  close(): Promise<void>;
}

/** Builds each component the CLI runs from the configuration. */
export interface Wiring {
  loadConfig(file: string): Promise<Config>;
  audit(config: Config): Promise<Audit & Closable>;
  /** The caller view over the vault; holds the pinned root open until closed. */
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
    try {
      const tools = createTools({
        vault: new TypeVault(config, resolver),
        audit,
        grants: config.grants,
        bounds: config.bounds,
        searchable: (rel) => isTextPath(config.types, rel),
      });
      return { tools, close: () => resolver.close() };
    } catch (error) {
      await resolver.close();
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
