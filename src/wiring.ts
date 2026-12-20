import type { Audit, Config, Tools, Vault } from "./contracts.js";
import { openFileAudit } from "./audit/file-audit.js";
import { createAccessAuthenticator, type Authenticate } from "./auth/access.js";
import { loadConfig, statIdentity } from "./config/config.js";
import { dryRun, type DryRunReport } from "./dryrun/dryrun.js";
import { hostRootType, type RootType } from "./fs/root-type.js";
import { FactStore } from "./policy/facts.js";
import { isTextPath, mediaTypeOf, TypeVault } from "./policy/vault.js";
import { LinuxResolver } from "./resolver/resolver.js";
import { uploadExtensions } from "./upload/types.js";
import type { FactsSource } from "./view/access.js";
import { createTools } from "./view/tools.js";
import { findMv, LinuxWriter } from "./write/writer.js";

/** A component holding open handles until closed. */
export interface Closable {
  close(): Promise<void>;
}

/** Builds each component the CLI runs from the configuration. */
export interface Wiring {
  loadConfig(file: string): Promise<Config>;
  audit(config: Config): Promise<Audit & Closable>;
  /** With writes on, fails when no mv refuses to replace or copy; run before `audit`, so a refusal leaves no audit file. */
  checkWrites(config: Config): Promise<void>;
  /** The caller view over the vault; holds the pinned root open until closed. With writes on, fails without a no-replace mv. */
  tools(config: Config, audit: Audit): Promise<{ readonly tools: Tools } & Closable>;
  authenticate(config: Config): Authenticate;
  dryRun(config: Config): Promise<DryRunReport>;
  /** The vault and facts the server would use, for `explain` and `audit`; read-only, holds the pinned root open until closed. */
  inspect(config: Config): Promise<{ readonly vault: Vault; readonly facts: FactsSource } & Closable>;
}

/** The facts store; a rule over git-crypt coverage needs a working probe (ADR-003, R9). */
async function factStore(config: Config): Promise<FactStore> {
  const facts = new FactStore({ root: config.root, maxContentBytes: config.bounds.fileBytes });
  if (config.usesGitCrypt) {
    const problem = await facts.probe();
    if (problem !== undefined) throw new Error(`git-crypt coverage probe failed: ${problem}`);
  }
  return facts;
}

/** The release components, with `rootType` checking the root at load and on each held root descriptor, and `mv` the candidates for the no-replace mv. */
export function wiringWith(rootType: RootType, mv?: readonly string[]): Wiring {
  return {
    loadConfig: (file) => loadConfig(file, statIdentity, rootType),
    checkWrites: async (config) => {
      if (config.writes) await findMv(mv);
    },
    audit: (config) =>
      openFileAudit({ file: config.audit.file, keyFile: config.audit.keyFile, root: config.root }),
    tools: async (config, audit) => {
      const resolver = await LinuxResolver.create(config.root, {}, rootType);
      let writer: LinuxWriter | undefined;
      const close = async (): Promise<void> => {
        await writer?.close();
        await resolver.close();
      };
      try {
        const textPath = (rel: string): boolean => isTextPath(config.types, rel);
        const mediaType = (rel: string): string | undefined => mediaTypeOf(config.types, rel);
        const facts = await factStore(config);
        if (config.writes) writer = await LinuxWriter.create(config.root, { rootType, ...(mv === undefined ? {} : { mv }) });
        const tools = createTools({
          vault: new TypeVault(config, resolver),
          audit,
          access: config.access,
          facts,
          bounds: config.bounds,
          searchable: textPath,
          ...(writer === undefined
            ? {}
            : { writes: { writer, crypt: facts, textPath, mediaType, uploads: uploadExtensions(config.types, config.uploadTypes) } }),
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
    dryRun: async (config) => {
      const resolver = await LinuxResolver.create(config.root, {}, rootType);
      try {
        return await dryRun(config, resolver);
      } finally {
        await resolver.close();
      }
    },
    inspect: async (config) => {
      const resolver = await LinuxResolver.create(config.root, {}, rootType);
      try {
        return { vault: new TypeVault(config, resolver), facts: await factStore(config), close: () => resolver.close() };
      } catch (error) {
        await resolver.close();
        throw error;
      }
    },
  };
}

/** The release components on the running host. */
export const wiring: Wiring = wiringWith(hostRootType);
