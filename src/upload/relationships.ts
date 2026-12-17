import type { Refusal } from "./refusal.js";
import { attribute, startTags } from "./xml.js";

const EXTERNAL_LINK: Refusal = { code: "external-link", message: "links an external template or object" };
const NOT_RASTER: Refusal = { code: "embedded-object", message: "embeds an object that is not a raster image" };
const ACTIVEX: Refusal = { code: "activex", message: "contains ActiveX controls" };
const MACRO: Refusal = { code: "macro", message: "contains a VBA macro project" };
/** Relationship types (last segment, lowercase) whose target a reader runs or embeds, wherever the part sits. */
const OBJECT_TYPES: ReadonlyMap<string, Refusal> = new Map([
  ["oleobject", NOT_RASTER],
  ["package", NOT_RASTER],
  ["control", ACTIVEX],
  ["activexcontrol", ACTIVEX],
  ["activexcontrolbinary", ACTIVEX],
  ["vbaproject", MACRO],
  ["vbaprojectsignature", MACRO],
  ["wordvbadata", MACRO],
]);

/** What an OPC `.rels` part (see `xmlText`) allows: its external hyperlinks' ids, or the refusal. */
export type Relationships = { readonly hyperlinks: ReadonlySet<string> } | Refusal;

/**
 * Reads an OPC `.rels` part: refused when a relationship's `TargetMode` is
 * anything but `Internal` and its type does not end in `/hyperlink` (an
 * attached template, OLE object, frame, subdocument, image), when its type
 * names an OLE object, package, ActiveX control or VBA project, or when a
 * `Relationship` tag does not parse.
 */
export function readRelationships(text: string): Relationships {
  const relationships = startTags(text, "relationship");
  if (relationships === undefined) return { code: "malformed-package", message: "has an unreadable XML part" };
  const hyperlinks = new Set<string>();
  for (const attributes of relationships) {
    const mode = attribute(attributes, "targetmode");
    const type = (attribute(attributes, "type") ?? "").trim().toLowerCase();
    const kind = type.slice(type.lastIndexOf("/") + 1);
    const external = mode !== undefined && mode.trim().toLowerCase() !== "internal";
    if (external && kind !== "hyperlink") return EXTERNAL_LINK;
    const object = OBJECT_TYPES.get(kind);
    if (object !== undefined) return object;
    if (external) hyperlinks.add((attribute(attributes, "id") ?? "").trim());
  }
  return { hyperlinks };
}

/** The part a `.rels` part describes, lowercased: `a/_rels/b.xml.rels` is `a/b.xml`, `_rels/.rels` the package (""). */
export function sourceOf(rels: string): string | undefined {
  const match = /^((?:.*\/)?)_rels\/([^/]*)\.rels$/u.exec(rels.toLowerCase());
  return match === null ? undefined : `${match[1] ?? ""}${match[2] ?? ""}`;
}
