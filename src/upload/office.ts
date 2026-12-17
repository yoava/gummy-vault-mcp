import { OBJECT_TYPES, readRelationships, resolveInside, sourceOf, unsafeReference } from "./relationships.js";
import { hasSvgRoot } from "./svg.js";
import type { Refusal } from "./refusal.js";
import { UPLOAD_TYPES, type UploadType } from "./types.js";
import { attribute, decodeXml, localName, type Tag, tags, xmlText } from "./xml.js";
import { listZip, readEntry, type ZipEntry } from "./zip.js";

/** Largest `[Content_Types].xml` read. */
const MAX_CONTENT_TYPES_BYTES = 1024 * 1024;
/** Largest ODF `mimetype` entry read. */
const MAX_MIMETYPE_BYTES = 256;
/** Embedded parts allowed: raster images, by extension and signature. */
const RASTER = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "heic", "bmp", "tiff"]);
/** OOXML part folders whose `vba*.bin` parts hold macros. */
const OOXML_PARTS = new Set(["word", "xl", "ppt"]);
/** ODF folders holding Basic or other script macros. */
const ODF_SCRIPTS = new Set(["basic", "scripts"]);

const NOT_RASTER: Refusal = { code: "embedded-object", message: "embeds an object that is not a raster image" };
const EXTERNAL_LINK: Refusal = { code: "external-link", message: "links an external template or object" };
const OUTSIDE: Refusal = { code: "external-link", message: "links a target outside the package" };
const PART_TYPE: Refusal = { code: "part-type", message: "holds a part that is neither XML, an image, printer settings nor a font" };
const UNDECLARED: Refusal = { code: "part-type", message: "holds a part with no declared content type" };
const BAD_IMAGE: Refusal = { code: "part-type", message: "holds an image part its content does not match" };

/** How a part is checked: scanned as XML (svg also by its root, VML with its own rules), matched by signature, or kept as opaque printer settings or font data its place and type allow. */
type PartKind = "xml" | "vml" | "svg" | "image" | "printer" | "font";

const OOXML = "application/vnd.openxmlformats-officedocument.";
const VML = `${OOXML}vmldrawing`;

/** Vector images by extension: the one content type each must declare and its signature. */
const VECTOR: ReadonlyMap<string, { readonly type: string; readonly signature: (bytes: Uint8Array) => boolean }> = new Map([
  ["emf", { type: "image/x-emf", signature: isEmf }],
  ["wmf", { type: "image/x-wmf", signature: isWmf }],
]);

/** Binary parts allowed only in their folder under their declared type: printer settings and embedded fonts. */
const OPAQUE: readonly { readonly kind: "printer" | "font"; readonly folder: string; readonly name: RegExp; readonly types: ReadonlySet<string> }[] = [
  {
    kind: "printer",
    folder: "printersettings",
    name: /^printersettings\d*\.bin$/u,
    types: new Set(["spreadsheetml", "wordprocessingml", "presentationml"].map((kind) => `${OOXML}${kind}.printersettings`)),
  },
  { kind: "font", folder: "fonts", name: /\.odttf$/u, types: new Set([`${OOXML}obfuscatedfont`]) },
  { kind: "font", folder: "fonts", name: /\.fntdata$/u, types: new Set(["application/x-fontdata"]) },
];

/** The relationship types (last segment, lowercase) each part kind may be the target of; a scanned XML part may be the target of any. */
const LINK_KINDS: ReadonlyMap<PartKind, ReadonlySet<string>> = new Map([
  ["printer", new Set(["printersettings"])],
  ["font", new Set(["font", "embeddedfont", "obfuscatedfont", "fontdata"])],
  ["image", new Set(["image", "thumbnail"])],
  ["svg", new Set(["image", "thumbnail"])],
]);
const LINK_KIND: Refusal = { code: "part-type", message: "links a part its relationship type does not fit" };
const MACRO: Refusal = { code: "macro", message: "binds a macro" };

/** An enhanced metafile: an EMR_HEADER record with the " EMF" signature at offset 40. */
function isEmf(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.subarray(0, 44));
  return head.length === 44 && head.readUInt32LE(0) === 1 && head.toString("latin1", 40, 44) === " EMF";
}

/** A Windows metafile: the placeable header key, or a memory or disk metafile header of nine words. */
function isWmf(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.subarray(0, 6));
  if (head.length < 6) return false;
  if (head.readUInt32LE(0) === 0x9ac6cdd7) return true;
  const kind = head.readUInt16LE(0);
  const version = head.readUInt16LE(4);
  return (kind === 1 || kind === 2) && head.readUInt16LE(2) === 9 && (version === 0x100 || version === 0x300);
}

/** How an OOXML part is checked, from its lowercased path, extension and declared content type; undefined refuses it outside `embeddings/`. */
function ooxmlKind(name: string, ext: string, contentType: string): PartKind | undefined {
  if (ext === "svg") return contentType === "image/svg+xml" ? "svg" : undefined;
  const vector = VECTOR.get(ext);
  if (vector !== undefined) return contentType === vector.type ? "image" : undefined;
  // A VML drawing by its type or extension gets the VML rules, whichever XML type it claims.
  if (contentType === VML || (ext === "vml" && /[/+]xml$/u.test(contentType))) return "vml";
  if (ext === "vml") return undefined;
  if (ext === "xml" || ext === "rels" || /[/+]xml$/u.test(contentType)) return "xml";
  if (RASTER.has(ext)) return "image";
  const segments = name.split("/");
  const folder = segments.at(-2);
  const base = segments.at(-1) ?? "";
  return OPAQUE.find((rule) => rule.folder === folder && rule.name.test(base) && rule.types.has(contentType))?.kind;
}
const EXTERNAL_WORKBOOK: Refusal = { code: "dde", message: "links external workbooks" };
const DDE: Refusal = { code: "dde", message: "contains a DDE field" };
const EVENTS: Refusal = { code: "macro", message: "contains event listeners or scripts" };
/** A field code whose first word is DDE or DDEAUTO. */
const DDE_FIELD = /^\s*"?dde(?:auto)?(?=[\s"\\]|$)/iu;
/** OpenDocument elements (local names) refused, with the reason. */
const ODF_ELEMENTS: ReadonlyMap<string, Refusal> = new Map([
  ["event-listener", EVENTS],
  ["event-listeners", EVENTS],
  ["script", EVENTS],
  ["dde-connection-decl", DDE],
  ["dde-connection-decls", DDE],
  ["dde-link", DDE],
  ["dde-source", DDE],
  ["object-ole", NOT_RASTER],
  ["applet", NOT_RASTER],
  ["plugin", NOT_RASTER],
]);
/** OOXML elements whose `id` attribute may name an external hyperlink relationship. */
const HYPERLINK_TAGS = new Set(["hyperlink", "hlinkclick", "hlinkhover", "hlinkmouseover"]);

/**
 * Checks an OOXML (docx, xlsx, pptx) or OpenDocument (odt, ods, odp)
 * package: a well-formed ZIP (see `listZip`); no macro, ActiveX or
 * external-workbook part; no part under `embeddings/` other than a raster
 * image by extension and signature; the main part its extension promises
 * (`[Content_Types].xml` declaring it, without macro-enabled, ActiveX or
 * external-link types, or a `mimetype` entry naming it); and every XML
 * part plain UTF-8 without a DTD (see `xmlText`), references decoded,
 * with no `.rels` link to an external target other than a hyperlink, no
 * DDE field and no ODF event listener, script or script link. Parts
 * inflate within `inflateBytes` in all.
 */
export function checkOffice(bytes: Uint8Array, extension: string, type: UploadType, inflateBytes: number): Refusal | undefined {
  const listing = listZip(bytes);
  if (!listing.ok) return { code: "malformed-package", message: `${extension} is not a well-formed package: ${listing.problem}` };
  const { entries } = listing;
  const odf = type.deep === "odf";
  const named = (refusal: Refusal): Refusal => ({ code: refusal.code, message: `${extension} ${refusal.message}` });
  for (const entry of entries) {
    const active = activePart(entry, odf);
    if (active !== undefined) return named(active);
  }
  const declared = odf ? checkMimetype(bytes, extension, type, entries) : checkContentTypes(bytes, extension, type, entries);
  if (declared !== undefined && "code" in declared) return declared;
  // How each part is checked: in OOXML by its declared content type and place; in ODF, XML or raster by extension.
  const parts = new Map<string, { readonly entry: ZipEntry; readonly kind: PartKind | undefined; readonly type: string | undefined }>();
  for (const entry of entries) {
    const part = partOf(entry);
    if (part.folder) continue;
    const name = entry.name.toLowerCase();
    let kind: PartKind | undefined = part.ext === "xml" || part.ext === "rels" ? "xml" : RASTER.has(part.ext) ? "image" : undefined;
    let type: string | undefined;
    if (declared !== undefined && name !== "[content_types].xml") {
      type = declared.overrides.get(`/${name}`) ?? declared.defaults.get(part.ext);
      if (type === undefined) return named(UNDECLARED);
      kind = ooxmlKind(name, part.ext, type);
      if (kind === undefined && !part.embedded) return named(PART_TYPE);
    }
    parts.set(name, { entry, kind, type });
  }
  let budget = inflateBytes;
  const read = (entry: ZipEntry): Uint8Array | Refusal => {
    const content = readEntry(bytes, entry, budget);
    if (!content.ok) {
      return content.problem === "too-large"
        ? { code: "inflate-limit", message: `${extension} expands past the check limit` }
        : { code: "malformed-package", message: `${extension} has a damaged part` };
    }
    budget -= content.bytes.length;
    return content.bytes;
  };
  // Relationships first, so each part knows which of its ids name external hyperlinks.
  const hyperlinks = new Map<string, ReadonlySet<string>>();
  const targetedBy = new Map<string, Set<string>>();
  for (const [name, { entry }] of parts) {
    if (partOf(entry).ext !== "rels") continue;
    const content = read(entry);
    if (!(content instanceof Uint8Array)) return content;
    const text = xmlText(content);
    const relationships = text === undefined ? undefined : readRelationships(text);
    if (relationships === undefined) return named(UNREADABLE);
    const source = sourceOf(name) ?? name;
    const base = source.slice(0, source.lastIndexOf("/") + 1);
    const ids = new Set(hyperlinks.get(source));
    for (const relationship of relationships) {
      if (relationship.external && relationship.kind !== "hyperlink") return named(EXTERNAL_LINK);
      const object = OBJECT_TYPES.get(relationship.kind);
      if (object !== undefined) return named(object);
      if (relationship.external) {
        ids.add(relationship.id);
        continue;
      }
      // A target inside the package loads a part checked here, or nothing when it dangles.
      const target = resolveInside(base, relationship.target, true);
      if (target === undefined) return named(OUTSIDE);
      if (parts.has(target) && !fitsLink(parts.get(target)?.kind, relationship.kind)) return named(LINK_KIND);
      targetedBy.set(target, (targetedBy.get(target) ?? new Set()).add(relationship.kind));
    }
    if (source !== "" && ids.size > 0) hyperlinks.set(source, ids);
  }
  for (const [name, { entry, kind, type }] of parts) {
    if (kind === undefined || kind === "printer" || kind === "font") continue;
    const content = read(entry);
    if (!(content instanceof Uint8Array)) return content;
    const part = partOf(entry);
    if (kind === "image") {
      const signature = VECTOR.get(part.ext)?.signature ?? UPLOAD_TYPES[part.ext]?.signature;
      if (signature?.(content) !== true) return named(part.embedded ? NOT_RASTER : BAD_IMAGE);
      continue;
    }
    if (part.ext === "rels") continue;
    if (kind === "svg" && !hasSvgRoot(Buffer.from(content).toString("utf8"))) return named(BAD_IMAGE);
    const text = xmlText(content);
    const mode: LinkMode = kind === "vml" || kind === "svg" ? kind : isCustomData(name, kind, type, targetedBy.get(name)) ? "data" : "xml";
    const refusal = text === undefined ? UNREADABLE : odf ? odfPart(text, name) : ooxmlPart(text, name, mode, hyperlinks.get(name));
    if (refusal !== undefined) return named(refusal);
    hyperlinks.delete(name);
  }
  // A hyperlink from a part not scanned here could be used as anything.
  return hyperlinks.size > 0 ? named(EXTERNAL_LINK) : undefined;
}

const UNREADABLE: Refusal = { code: "malformed-package", message: "has an unreadable XML part" };

/**
 * A DDE or DDEAUTO field (a simple field's `instr`, or a complex field's
 * `instrText` runs joined from its `begin` to its `separate` or `end`,
 * nested fields apart), or an external hyperlink relationship in
 * `hyperlinks` named by anything but a hyperlink element's `id`.
 */
function ooxmlPart(text: string, name: string, mode: LinkMode, hyperlinks: ReadonlySet<string> | undefined): Refusal | undefined {
  const found = tags(text);
  if (found === undefined) return UNREADABLE;
  const base = name.slice(0, name.lastIndexOf("/") + 1);
  const fields: string[] = [];
  for (const tag of found) {
    if (tag.end) continue;
    const refusal = mode === "data" ? undefined : linkRefusal(tag, base, mode);
    if (refusal !== undefined) return refusal;
    if (hyperlinks !== undefined) {
      for (const [name, value] of tag.attributes) {
        if (hyperlinks.has(value.trim()) && !(localName(name) === "id" && HYPERLINK_TAGS.has(tag.local))) return EXTERNAL_LINK;
      }
    }
    if (tag.local === "fldsimple" && DDE_FIELD.test(attribute(tag.attributes, "instr") ?? "")) return DDE;
    if (tag.local === "fldchar") {
      const kind = (attribute(tag.attributes, "fldchartype") ?? "").trim().toLowerCase();
      if (kind === "begin") fields.push("");
      if ((kind === "separate" || kind === "end") && DDE_FIELD.test(fields.at(-1) ?? "")) return DDE;
      if (kind === "end") fields.pop();
    }
    if (tag.local === "instrtext" && !tag.empty) {
      const next = text.indexOf("<", tag.after);
      const run = decodeXml(text.slice(tag.after, next === -1 ? text.length : next));
      fields.push((fields.pop() ?? "") + run);
    }
  }
  return fields.some((code) => DDE_FIELD.test(code)) ? DDE : undefined;
}

/** Whether a part of `kind` may be the target of a relationship of type `link`: XML of any, the others only of their own types. */
function fitsLink(kind: PartKind | undefined, link: string): boolean {
  if (kind === undefined) return false;
  if (kind === "xml" || kind === "vml") return true;
  return LINK_KINDS.get(kind)?.has(link) === true;
}

/** How a scanned OOXML part's links are checked: VML and svg by their own rules, custom XML data not at all. */
type LinkMode = "xml" | "vml" | "svg" | "data";

const CUSTOM_DATA_TYPES = new Set(["application/xml", "text/xml"]);
const CUSTOM_LINKS = new Set(["customxml", "customxmlprops"]);
/** An element id fragment, such as `#grad1`. */
const FRAGMENT = /^#[\p{L}\p{N}_.-]+$/u;

/**
 * Whether a part is custom XML data, which no writer renders or follows:
 * XML under `customXml/`, declared as plain XML or custom XML properties,
 * and the target of no relationship but custom XML ones.
 */
function isCustomData(name: string, kind: PartKind, type: string | undefined, links: ReadonlySet<string> | undefined): boolean {
  if (kind !== "xml" || !name.startsWith("customxml/") || type === undefined) return false;
  if (!CUSTOM_DATA_TYPES.has(type) && !type.includes("customxmlproperties")) return false;
  return [...(links ?? [])].every((link) => CUSTOM_LINKS.has(link));
}

/** Whether a value reads as a URL or network path: a ":" before its first "/", or a leading `\\` or `//`. */
function urlLike(value: string): boolean {
  const text = value.trim();
  if (/^[/\\]{2}/u.test(text)) return true;
  const colon = text.indexOf(":");
  const slash = text.indexOf("/");
  return colon !== -1 && (slash === -1 || colon < slash);
}

/**
 * A macro binding or a link out of the package on one tag: an element or
 * attribute whose local name holds "macro" (in VML any; elsewhere a
 * non-empty attribute, as writers emit `macro=""`); an attribute whose
 * local name ends in `href` or `src` that does not stay inside the package
 * (an element id fragment passes, and in svg an inert `data:` URI); in
 * VML, any other attribute value that reads as a URL or network path
 * (CSS `style` and namespace declarations apart). Relationship ids
 * (`r:id`, `o:relid`) are checked through their relationships.
 */
function linkRefusal(tag: Tag, base: string, mode: LinkMode): Refusal | undefined {
  if (tag.local.includes("macro")) return MACRO;
  for (const [key, value] of tag.attributes) {
    const local = localName(key);
    if (local.includes("macro") && (mode === "vml" || value.trim() !== "")) return MACRO;
    if (local.endsWith("href") || local.endsWith("src")) {
      if (FRAGMENT.test(value) || (mode === "svg" && /^data:/iu.test(value))) continue;
      if (resolveInside(base, value, true) === undefined) return OUTSIDE;
      continue;
    }
    if (mode === "vml" && key !== "style" && key !== "xmlns" && !key.startsWith("xmlns:") && urlLike(value) && resolveInside(base, value, true) === undefined) {
      return OUTSIDE;
    }
  }
  return undefined;
}

/**
 * An OpenDocument event listener, script, DDE link, OLE object, applet or
 * plugin element (any prefix), an `href` outside the package on anything
 * but a hyperlink, an OLE media type or a script link.
 */
function odfPart(text: string, name: string): Refusal | undefined {
  const found = tags(text);
  if (found === undefined) return UNREADABLE;
  for (const tag of found) {
    if (tag.end) continue;
    const refusal = ODF_ELEMENTS.get(tag.local);
    if (refusal !== undefined) return refusal;
    const href = attribute(tag.attributes, "href");
    if (href === undefined || tag.local === "a") continue;
    if (name === "meta.xml" && tag.local === "template" ? !isTemplateHref(href) : resolveInside("", href) === undefined) return OUTSIDE;
  }
  const decoded = decodeXml(text).toLowerCase();
  if (decoded.includes("vnd.sun.star.oleobject")) return NOT_RASTER;
  return decoded.includes("vnd.sun.star.script:") ? EVENTS : undefined;
}

/**
 * Whether a document template link names a local file: a relative
 * reference (it may climb above the package, to a template folder) or a
 * `file:///` URL with no host, in the raw text and decoded. A writer only
 * offers to update styles from it.
 */
function isTemplateHref(href: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(href);
  } catch {
    return false;
  }
  return [href, decoded].every((reference) => {
    if (reference === "" || reference.includes("\\")) return false;
    // A file URL is the one place a ":" may come before the first "/", as may a drive letter right after it.
    const local = /^file:\/\/\/(?!\/)/iu.test(reference) ? reference.slice("file:///".length).replace(/^[a-z]:\//iu, "") : reference;
    return !unsafeReference(local) && !local.startsWith("//") && (local !== reference || !reference.startsWith("/"));
  });
}

/** An entry's lowercased path segments and extension, and whether it is a file under `embeddings/`. */
function partOf(entry: ZipEntry): { readonly segments: readonly string[]; readonly ext: string; readonly embedded: boolean; readonly folder: boolean } {
  const segments = entry.name.toLowerCase().split("/");
  const base = segments.at(-1) ?? "";
  const dot = base.lastIndexOf(".");
  const folder = base === "" && entry.size === 0;
  return { segments, ext: dot === -1 ? "" : base.slice(dot + 1), embedded: !folder && segments.slice(0, -1).includes("embeddings"), folder };
}

/** The macro, ActiveX, external-workbook or non-raster embedded part an entry is, if any; the message omits the extension. */
function activePart(entry: ZipEntry, odf: boolean): Refusal | undefined {
  const { segments, ext, embedded } = partOf(entry);
  const base = segments.at(-1) ?? "";
  const top = segments[0] ?? "";
  if (base === "vbaproject.bin" || (OOXML_PARTS.has(top) && base.startsWith("vba") && ext === "bin")) {
    return { code: "macro", message: "contains a VBA macro project" };
  }
  if (odf && segments.length > 1 && ODF_SCRIPTS.has(top)) return { code: "macro", message: "contains macros" };
  if (segments.includes("activex")) return { code: "activex", message: "contains ActiveX controls" };
  if (segments.slice(0, -1).includes("externallinks")) return EXTERNAL_WORKBOOK;
  if (embedded && !RASTER.has(ext)) return NOT_RASTER;
  // An OpenDocument OLE object is an `Object N` file; an embedded document is a folder.
  if (odf && segments.length === 1 && /^object \d+$/u.test(base)) return NOT_RASTER;
  return undefined;
}

/** Content types a `[Content_Types].xml` declares, lowercased: by extension, and by part name (with its leading `/`). */
interface Declared {
  readonly defaults: ReadonlyMap<string, string>;
  readonly overrides: ReadonlyMap<string, string>;
}

function checkContentTypes(bytes: Uint8Array, extension: string, type: UploadType, entries: readonly ZipEntry[]): Declared | Refusal {
  const text = entryText(bytes, entries, "[Content_Types].xml", MAX_CONTENT_TYPES_BYTES);
  const unreadable: Refusal = { code: "malformed-package", message: `${extension} has an unreadable [Content_Types].xml` };
  if (typeof text !== "string") return text.missing ? { code: "malformed-package", message: `${extension} has no [Content_Types].xml` } : unreadable;
  const folded = decodeXml(text).toLowerCase();
  if (folded.includes("macroenabled") || folded.includes("vbaproject") || folded.includes("macrosheet")) {
    return { code: "macro", message: `${extension} declares macro-enabled content` };
  }
  if (folded.includes("activex")) return { code: "activex", message: `${extension} contains ActiveX controls` };
  if (folded.includes("externallink")) return { code: EXTERNAL_WORKBOOK.code, message: `${extension} ${EXTERNAL_WORKBOOK.message}` };
  if (type.main === undefined || !folded.includes(type.main.toLowerCase())) {
    return { code: "wrong-kind", message: `${extension} does not declare a ${extension} main part` };
  }
  const found = tags(text);
  if (found === undefined) return unreadable;
  const defaults = new Map<string, string>();
  const overrides = new Map<string, string>();
  const contentType = (attributes: ReadonlyMap<string, string>): string => (attribute(attributes, "contenttype") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  for (const tag of found) {
    if (tag.end) continue;
    if (tag.local === "default") defaults.set((attribute(tag.attributes, "extension") ?? "").trim().toLowerCase(), contentType(tag.attributes));
    if (tag.local === "override") overrides.set((attribute(tag.attributes, "partname") ?? "").trim().toLowerCase(), contentType(tag.attributes));
  }
  return { defaults, overrides };
}

function checkMimetype(bytes: Uint8Array, extension: string, type: UploadType, entries: readonly ZipEntry[]): Refusal | undefined {
  const text = entryText(bytes, entries, "mimetype", MAX_MIMETYPE_BYTES, false);
  if (typeof text !== "string") return { code: "malformed-package", message: `${extension} ${text.missing ? "has no mimetype entry" : "has an unreadable mimetype entry"}` };
  if (text !== type.main) return { code: "wrong-kind", message: `${extension} mimetype entry does not name a ${extension} document` };
  return undefined;
}

/** An entry's text by exact name (as XML, see `xmlText`, unless `xml` is false), or why there is none. */
function entryText(
  bytes: Uint8Array,
  entries: readonly ZipEntry[],
  name: string,
  maxBytes: number,
  xml = true,
): string | { readonly missing: boolean } {
  const entry = entries.find((e) => e.name === name);
  if (entry === undefined) return { missing: true };
  const content = readEntry(bytes, entry, maxBytes);
  if (!content.ok) return { missing: false };
  if (xml) return xmlText(content.bytes) ?? { missing: false };
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(content.bytes);
  } catch {
    return { missing: false };
  }
}
