import type { Config, RuleType, Vault, Verdict } from "../contracts.js";
import { segmentsOf, type StatusResolver } from "../resolver/resolver.js";

/** Media types served as decoded text; every other configured type is served as bytes. */
export function isTextType(mediaType: string): boolean {
  return mediaType.startsWith("text/") || mediaType === "application/json" || mediaType.endsWith("+json");
}

/** Lowercase extension of the last segment, or undefined when it has none. */
function extensionOf(name: string): string | undefined {
  const dot = name.lastIndexOf(".");
  return dot <= 0 || dot === name.length - 1 ? undefined : name.slice(dot + 1).toLowerCase();
}

/**
 * Vault for release 0.1 (R3, R9): dot segments and types outside
 * `config.types` are denied; every other rule of the deny policy is P2.
 */
export class TypeVault implements Vault {
  constructor(
    private readonly config: Pick<Config, "types">,
    private readonly resolver: StatusResolver,
  ) {}

  pathRule(rel: string): RuleType | undefined {
    const segments = segmentsOf(rel);
    if (segments === undefined) return "outside-root";
    if (segments.some((segment) => segment.startsWith("."))) return "dot";
    return this.mediaType(segments[segments.length - 1] ?? "") === undefined ? "type" : undefined;
  }

  async get(rel: string, maxBytes: number): Promise<Verdict> {
    try {
      const rule = this.pathRule(rel);
      if (rule !== undefined) return { servable: false, rule };
      const status = await this.resolver.openStatus(rel, maxBytes);
      if (!status.ok) return { servable: false, rule: status.reason };
      const mediaType = this.mediaType(rel.slice(rel.lastIndexOf("/") + 1));
      if (mediaType === undefined) return { servable: false, rule: "type" };
      const { bytes } = status.file;
      if (!isTextType(mediaType)) return { servable: true, rel, mediaType, bytes };
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        return { servable: false, rule: "unparseable" };
      }
      return { servable: true, rel, mediaType, text, bytes };
    } catch {
      return { servable: false, rule: "unparseable" };
    }
  }

  async *candidates(): AsyncIterable<string> {
    for await (const rel of this.resolver.walk(() => false)) {
      if (this.pathRule(rel) === undefined) yield rel;
    }
  }

  private mediaType(name: string): string | undefined {
    const extension = extensionOf(name);
    return extension !== undefined && Object.hasOwn(this.config.types, extension)
      ? this.config.types[extension]
      : undefined;
  }
}
