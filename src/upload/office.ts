import { markupRefusal } from "./active.js";
import { decodeBase64 } from "./base64.js";
import { ADD_IN, EXTERNAL_DATA, isSafeLink, OBJECT_TYPES, readRelationships, resolveInside, sourceOf, unsafeReference } from "./relationships.js";
import { blankDoctype, hasSvgRoot, mentionsSvg } from "./svg.js";
import type { Refusal } from "./refusal.js";
import { UPLOAD_TYPES, type UploadType } from "./types.js";
import { attribute, decodeXml, isNamespaceDeclaration, localName, repeatsLocal, startTags, type Tag, tags, xmlText } from "./xml.js";
import { listZip, readEntry, type ZipEntry } from "./zip.js";

/** Largest `[Content_Types].xml` read. */
const MAX_CONTENT_TYPES_BYTES = 1024 * 1024;
/** Largest ODF `mimetype` entry read. */
const MAX_MIMETYPE_BYTES = 256;
/** Raster images, by extension and signature: allowed as parts and under `embeddings/`. */
const RASTER = new Set(["png", "jpg", "jpeg", "jpe", "gif", "webp", "avif", "heic", "bmp", "tiff", "tif"]);
/** Raster extensions whose signature is another's. */
const SIGNATURE_OF: ReadonlyMap<string, string> = new Map([
  ["jpe", "jpeg"],
  ["tif", "tiff"],
]);
/** Folders, at any depth, holding Basic or other script macros in ODF, or Excel 4.0 macro sheets. */
const ODF_SCRIPTS = new Set(["basic", "scripts"]);
/** Packages an OOXML part may embed under `embeddings/`, with the content type each must declare; each is checked in its own right. */
const EMBEDDED_PACKAGES: ReadonlyMap<string, string> = new Map([
  ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
]);
/** Deepest package nesting checked: a package, and one package embedded in it. */
const MAX_PACKAGE_DEPTH = 1;
/** Audio and video a presentation holds under `media/`, with the content types each may declare; the signature is the upload type's. */
const MEDIA: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["mp4", new Set(["video/mp4"])],
  ["m4a", new Set(["audio/mp4", "audio/x-m4a"])],
  ["wav", new Set(["audio/wav", "audio/x-wav", "audio/vnd.wave"])],
  ["mov", new Set(["video/quicktime"])],
]);

const NOT_RASTER: Refusal = { code: "embedded-object", message: "embeds an object that is not a raster image" };
const EXTERNAL_LINK: Refusal = { code: "external-link", message: "links an external template or object" };
const OUTSIDE: Refusal = { code: "external-link", message: "links a target outside the package" };
const PART_TYPE: Refusal = { code: "part-type", message: "holds a part that is neither XML, an image, printer settings nor a font" };
const UNDECLARED: Refusal = { code: "part-type", message: "holds a part with no declared content type" };
const BAD_IMAGE: Refusal = { code: "part-type", message: "holds an image part its content does not match" };
const TYPE_CONFLICT: Refusal = { code: "part-type", message: "holds a part whose name and declared content type disagree" };
const OPAQUE_MEMBER: Refusal = { code: "part-type", message: "holds a member that is not XML, a known image or a metafile" };
/** A declared svg content type, parameters allowed. */
const SVG_TYPE = /^image\/svg\+xml(?:\s*;|$)/u;
/** Relationship types (last segment, lowercase) whose target a reader renders as an image, so generic XML does not fit them. */
const IMAGE_LINKS: ReadonlySet<string> = new Set(["image", "thumbnail", "hdphoto"]);

/**
 * How a part is checked: scanned as XML (svg also by its root, VML with
 * its own rules); an image or media matched by signature; an embedded
 * package checked in its own right; or kept as opaque printer settings,
 * font data or an empty signature origin its place and type allow.
 */
type PartKind = "xml" | "vml" | "svg" | "image" | "media" | "package" | "printer" | "font" | "origin";

const OOXML = "application/vnd.openxmlformats-officedocument.";
const VML = `${OOXML}vmldrawing`;

/** Images by extension that must declare one content type, with their signature: vector metafiles and HD Photo, which PowerPoint's artistic effects write. */
const TYPED_IMAGES: ReadonlyMap<string, { readonly type: string; readonly signature: (bytes: Uint8Array) => boolean }> = new Map([
  ["emf", { type: "image/x-emf", signature: isEmf }],
  ["wmf", { type: "image/x-wmf", signature: isWmf }],
  ["wdp", { type: "image/vnd.ms-photo", signature: isJxr }],
  ["jxr", { type: "image/vnd.ms-photo", signature: isJxr }],
]);

/** Binary parts allowed only in their folder under their declared type: printer settings, embedded fonts and the (empty) signature origin. */
const OPAQUE: readonly { readonly kind: "printer" | "font" | "origin"; readonly folder: string; readonly name: RegExp; readonly types: ReadonlySet<string> }[] = [
  {
    kind: "printer",
    folder: "printersettings",
    name: /^printersettings\d*\.bin$/u,
    types: new Set(["spreadsheetml", "wordprocessingml", "presentationml"].map((kind) => `${OOXML}${kind}.printersettings`)),
  },
  { kind: "font", folder: "fonts", name: /\.odttf$/u, types: new Set([`${OOXML}obfuscatedfont`]) },
  { kind: "font", folder: "fonts", name: /\.fntdata$/u, types: new Set(["application/x-fontdata"]) },
  { kind: "origin", folder: "_xmlsignatures", name: /^origin\.sigs$/u, types: new Set(["application/vnd.openxmlformats-package.digital-signature-origin"]) },
];

/** The relationship types (last segment, lowercase) each part kind may be the target of; a scanned XML part may be the target of any. */
const LINK_KINDS: ReadonlyMap<PartKind, ReadonlySet<string>> = new Map([
  ["printer", new Set(["printersettings"])],
  ["font", new Set(["font", "embeddedfont", "obfuscatedfont", "fontdata"])],
  ["image", new Set(["image", "thumbnail", "hdphoto"])],
  ["svg", new Set(["image", "thumbnail"])],
  ["media", new Set(["video", "audio", "media"])],
  ["package", new Set(["package"])],
  ["origin", new Set(["origin"])],
]);
const LINK_KIND: Refusal = { code: "part-type", message: "links a part its relationship type does not fit" };
const MACRO: Refusal = { code: "macro", message: "binds a macro" };

/** An enhanced metafile: an EMR_HEADER record with the " EMF" signature at offset 40. */
function isEmf(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.subarray(0, 44));
  return head.length === 44 && head.readUInt32LE(0) === 1 && head.toString("latin1", 40, 44) === " EMF";
}

/** A JPEG XR (HD Photo) image: "II", 0xBC, then format version 0 or 1. */
function isJxr(bytes: Uint8Array): boolean {
  return bytes.length > 4 && bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0xbc && (bytes[3] === 0x00 || bytes[3] === 0x01);
}

/** Raster signatures an ODF picture or object replacement may carry, by the upload types that define them. */
const PICTURE_SIGNATURES = ["png", "jpeg", "gif", "bmp", "tiff", "webp"].map((ext) => UPLOAD_TYPES[ext]?.signature).filter((signature) => signature !== undefined);

/** Whether an ODF member of no checked kind is empty or a known image or metafile: a raster signature, EMF, WMF or a StarView metafile (`VCLMTF`). */
function isKnownPicture(bytes: Uint8Array): boolean {
  if (bytes.length === 0 || isEmf(bytes) || isWmf(bytes)) return true;
  if (Buffer.from(bytes.subarray(0, 6)).toString("latin1") === "VCLMTF") return true;
  return PICTURE_SIGNATURES.some((signature) => signature(bytes));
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

/** How an OOXML part is checked, from its lowercased path, extension and declared content type; undefined refuses it. */
function ooxmlKind(name: string, ext: string, contentType: string, embedded: boolean): PartKind | undefined {
  if (embedded) return EMBEDDED_PACKAGES.get(ext) === contentType ? "package" : RASTER.has(ext) ? "image" : undefined;
  if (ext === "svg") return contentType === "image/svg+xml" ? "svg" : undefined;
  const typed = TYPED_IMAGES.get(ext);
  if (typed !== undefined) return contentType === typed.type ? "image" : undefined;
  // A VML drawing by its type or extension gets the VML rules, whichever XML type it claims.
  if (contentType === VML || (ext === "vml" && /[/+]xml$/u.test(contentType))) return "vml";
  if (ext === "vml") return undefined;
  if (ext === "xml" || ext === "rels" || /[/+]xml$/u.test(contentType)) return "xml";
  if (RASTER.has(ext)) return "image";
  const segments = name.split("/");
  const folder = segments.at(-2);
  const base = segments.at(-1) ?? "";
  if (folder === "media" && MEDIA.get(ext)?.has(contentType) === true) return "media";
  return OPAQUE.find((rule) => rule.folder === folder && rule.name.test(base) && rule.types.has(contentType))?.kind;
}
const EXTERNAL_WORKBOOK: Refusal = { code: "dde", message: "links external workbooks" };
const DDE: Refusal = { code: "dde", message: "contains a DDE field" };
const EVENTS: Refusal = { code: "macro", message: "contains event listeners or scripts" };
const REMOTE_FIELD: Refusal = { code: "external-link", message: "contains a field that loads content from outside the document" };
const UNSAFE_LINK: Refusal = { code: "external-link", message: "has a hyperlink that is not http, https or mailto" };
const NESTED_PACKAGE: Refusal = { code: "embedded-object", message: "embeds a package inside an embedded package" };
const UNKNOWN_FIELD: Refusal = { code: "field", message: "contains a field that is not on the safe-field list" };
const NESTED_FIELD: Refusal = { code: "field", message: "builds a field's name or hyperlink from another field" };
/** Word fields (lowercase names) that only compute, format or point within the document; every other field refuses. */
const SAFE_FIELDS = new Set(
  "page numpages sectionpages date time createdate savedate printdate author title subject filename ref pageref noteref seq toc toa tc xe index styleref symbol eq formtext formcheckbox formdropdown if compare = numwords numchars docproperty bibliography citation addin hyperlink".split(" "),
);
/** Refused fields with a reason more telling than not being on the list. */
const REFUSED_FIELDS: ReadonlyMap<string, Refusal> = new Map([
  ["dde", DDE],
  ["ddeauto", DDE],
  ["includepicture", REMOTE_FIELD],
  ["includetext", REMOTE_FIELD],
  ["include", REMOTE_FIELD],
  ["import", REMOTE_FIELD],
  ["link", REMOTE_FIELD],
  ["database", REMOTE_FIELD],
  ["rd", REMOTE_FIELD],
  ["macrobutton", MACRO],
]);
/** Fields whose code may hold another field before its separator: the nested results are only compared or computed. */
const NESTING_FIELDS = new Set(["if", "=", "compare"]);
/** Deepest field nesting read; Word documents nest a few levels, so a deeper one refuses. */
const MAX_FIELD_DEPTH = 16;
const DEEP_FIELD: Refusal = { code: "field", message: "nests fields deeper than the check reads" };
/** The name of a field whose first token is empty, so it counts as named for the nesting gate. */
const EMPTY_NAME = '""';
/** HYPERLINK switches: those that take an argument, then those that take none. */
const HYPERLINK_ARGUMENT_SWITCHES = new Set(["l", "o", "t"]);
const HYPERLINK_SWITCHES = new Set(["l", "o", "t", "m", "n"]);
/** Longest field code kept; a longer one refuses, as its end is unseen. */
const MAX_FIELD_CODE = 65_536;
/** OpenDocument elements (local names) refused, with the reason. */
const ODF_ELEMENTS: ReadonlyMap<string, Refusal> = new Map([
  ["event-listener", EVENTS],
  ["event-listeners", EVENTS],
  ["script", EVENTS],
  ["dde-connection-decl", DDE],
  ["dde-connection-decls", DDE],
  ["dde-link", DDE],
  ["dde-source", DDE],
  ["cell-range-source", EXTERNAL_DATA],
  ["database-source-sql", EXTERNAL_DATA],
  ["database-source-query", EXTERNAL_DATA],
  ["database-source-table", EXTERNAL_DATA],
  ["object-ole", NOT_RASTER],
  ["applet", NOT_RASTER],
  ["plugin", NOT_RASTER],
]);
const EXTERNAL_FORMULA: Refusal = { code: "external-data", message: "has a formula that fetches, runs or links outside the file" };
/**
 * Where a formula sits, as the SpreadsheetML, DrawingML and OpenDocument
 * schemas type them (local names, lowercase, any prefix), in one place:
 * - `text`: elements whose text is a formula: cells and chart references
 *   (`f`), defined names, conditional formats, validations, and table
 *   calculated-column and totals-row formulas.
 * - `attributes`: attributes holding a formula on any element: OpenDocument
 *   `formula`, `condition` and `expression`, pivot `formula`, form control
 *   `linkedCell` and `listFillRange`, a shape's `textlink`, and every
 *   `value` and `val`: conditional-format thresholds (`calcext:condition`,
 *   formatting, color-scale and data-bar entries, `cfvo`) hold a formula
 *   there whatever their `type`, and checking all of them needs no reading
 *   of the element or of a `type` a duplicate could hide.
 * - `prefix`: element and attribute names starting `fmla`, the form control
 *   links of VML and `ctrlProp` parts.
 */
const FORMULA_LOCATIONS = {
  text: new Set(["f", "formula", "formula1", "formula2", "definedname", "calculatedcolumnformula", "totalsrowformula"]),
  attributes: new Set(["formula", "condition", "expression", "linkedcell", "listfillrange", "textlink", "value", "val"]),
  prefix: "fmla",
} as const;
/**
 * Functions that fetch, call code, or link outside the file, as a whole
 * name or a prefixed one (`_xlfn.IMAGE`, `COM.MICROSOFT.WEBSERVICE`).
 * INDIRECT turns any text, a cell's included, into a reference, so it can
 * name another document where no literal shows one.
 */
const EXTERNAL_FUNCTION = /(?<![A-Z0-9_])(?:WEBSERVICE|RTD|CALL|REGISTER(?:\.ID)?|DDE|IMAGE|HYPERLINK|INDIRECT)\s*\(/u;

/** A quote then `#`: OpenFormula's reference into another document, `'file:///b.ods'#$Sheet1.A1` or any `'<url>'#`. */
const EXTERNAL_DOCUMENT = /'\s*#/u;

/**
 * Whether a formula, string literals removed, calls an EXTERNAL_FUNCTION,
 * uses DDE's `app|topic!item` form, or names another document
 * (EXTERNAL_DOCUMENT, any quote, so no pairing hides one). Literals are
 * removed two ways and either match refuses, as a `'` escape in a
 * structured reference can move where a reader's string starts: by `"`
 * pairs alone, and by one left-to-right read where a `'` quoted name is
 * kept (a `"` inside it starts no string) and a `"` literal goes, each to
 * its closing quote (doubled quotes escape) or the end; EXTERNAL_DOCUMENT
 * is tested on the second. A formula holding `[` is also tested as
 * written, literals kept: a bracketed name (an Excel column name, an
 * OpenDocument reference) may hold a `"` that starts no string, so no
 * reading that removes literals is sure to find the code; `asWritten`
 * forces that test, for text whose quote pairing a reader may not share.
 */
function isExternalFormula(formula: string, asWritten = false): boolean {
  const parts: string[] = [];
  let copied = 0;
  let at = 0;
  while (at < formula.length) {
    const quote = formula[at];
    if (quote !== '"' && quote !== "'") {
      at += 1;
      continue;
    }
    let end = at + 1;
    while (end < formula.length && (formula[end] !== quote || formula[end + 1] === quote)) end += formula[end] === quote ? 2 : 1;
    if (quote === '"') {
      parts.push(formula.slice(copied, at), '""');
      copied = end + 1;
    }
    at = end + 1;
  }
  parts.push(formula.slice(copied));
  const code = parts.join("").toUpperCase();
  const literals = formula.replace(/"(?:[^"]|"")*"?/gu, '""').toUpperCase();
  const written = asWritten || formula.includes("[") ? [formula.toUpperCase()] : [];
  return (
    [code, ...written].some((form) => EXTERNAL_DOCUMENT.test(form) || namesWorkbook(form)) ||
    [code, literals, ...written].some((form) => form.includes("|") || EXTERNAL_FUNCTION.test(form))
  );
}

/** How far a sheet, workbook or defined name is looked for; Excel caps them at 255 characters, sheet names at 31. */
const MAX_NAME_SCAN = 260;
/** File extensions of workbooks and of the text and data files Excel opens as one. */
const WORKBOOK_EXTENSION = String.raw`\.(?:xl[a-z]{0,2}|ods|csv|txt|prn|dif|slk|dbf|xml|html?)`;
/**
 * A bracketed workbook, then a sheet or defined name (quoted or not, `:`
 * allowed for a 3D range) and `!`: `[1]Sheet1!A1`, `[1]!Total`,
 * `[b.xlsx]Sheet1:Sheet3!A1`, `[1]'My Sheet'!A1`. A structured reference
 * is never followed by `!`. In OpenFormula (`of:`), `!` before a `[`
 * reference is intersection, so that form is left to EXTERNAL_DOCUMENT.
 */
const workbookReference = (intersection: boolean): RegExp =>
  new RegExp(String.raw`\](?:[^\s()+\-*/^&=<>,;"'[\]{}!]{0,${String(MAX_NAME_SCAN)}}|'(?:[^']|''){0,${String(MAX_NAME_SCAN)}}')\s*!${intersection ? String.raw`(?!\s*\[)` : ""}`, "u");
const WORKBOOK_REFERENCE = workbookReference(false);
const OPENFORMULA_WORKBOOK_REFERENCE = workbookReference(true);
/** A workbook file named before `!` without brackets: `b.xlsx!Total`. Linear: a match starts only where a name does. */
const WORKBOOK_FILE = new RegExp(String.raw`(?<![\p{L}\p{N}_.])[\p{L}\p{N}_.]*${WORKBOOK_EXTENSION}\s*!`, "iu");
/** Characters a sheet name may not hold, or a workbook extension: a quoted name with one names a workbook by path, URL or file. */
const NOT_IN_SHEET_NAME = new RegExp(String.raw`[[\]\\/?*]|${WORKBOOK_EXTENSION}$`, "iu");

/**
 * Whether a formula names another workbook: WORKBOOK_REFERENCE,
 * WORKBOOK_FILE, or a quoted name before `!` (read back from its closing
 * quote, `''` an escaped quote) holding NOT_IN_SHEET_NAME or longer than
 * MAX_NAME_SCAN (`'\\host\share\[b.xlsx]Sheet1'!A1`,
 * `'https://example.com/[b.xlsx]S'!A1`).
 */
function namesWorkbook(formula: string): boolean {
  const reference = /^\s*of:/iu.test(formula) ? OPENFORMULA_WORKBOOK_REFERENCE : WORKBOOK_REFERENCE;
  if (reference.test(formula) || WORKBOOK_FILE.test(formula)) return true;
  for (let bang = formula.indexOf("!"); bang !== -1; bang = formula.indexOf("!", bang + 1)) {
    let close = bang - 1;
    while (close >= 0 && /\s/u.test(formula.charAt(close))) close -= 1;
    if (formula.charAt(close) !== "'") continue;
    let open = close - 1;
    while (open >= 0 && close - open <= MAX_NAME_SCAN && (formula.charAt(open) !== "'" || formula.charAt(open - 1) === "'")) open -= formula.charAt(open) === "'" ? 2 : 1;
    if (close - open > MAX_NAME_SCAN || NOT_IN_SHEET_NAME.test(formula.slice(open + 1, close))) return true;
  }
  return false;
}

/** Whether a tag is a formula-named element, whose text is a formula. */
function isFormulaElement(tag: Tag): boolean {
  return FORMULA_LOCATIONS.text.has(tag.local) || tag.local.startsWith(FORMULA_LOCATIONS.prefix);
}

/** A formula holding both text and markup: a reader may drop the markup and join the text around it. */
export const FORMULA_MARKUP: Refusal = { code: EXTERNAL_FORMULA.code, message: "has a formula holding markup the check cannot read" };
/** A formula-named element holding elements alone (an equation's `m:f`, a validation's `x14:formula1`); its children are checked by their own names. */
const ELEMENTS: unique symbol = Symbol("elements");

/**
 * The text of a non-empty element that holds only text, decoded, or
 * undefined when another tag comes before its own end tag: a reader may
 * drop that tag (an `mc:Ignorable` one) and join the text around it.
 */
function textOnly(text: string, tag: Tag): string | undefined {
  const next = text.indexOf("<", tag.after);
  const close = `</${tag.name}`;
  if (next === -1 || !text.startsWith(close, next) || !/^[\s>]/u.test(text.charAt(next + close.length))) return undefined;
  return decodeXml(text.slice(tag.after, next));
}

/**
 * The refusal for a tag holding an external formula, by its formula
 * attributes and, for a formula-named element, its text, which must be
 * all it holds; ELEMENTS when it starts with a child element instead, so
 * the caller refuses text beside its children.
 */
function formulaRefusal(text: string, tag: Tag): Refusal | typeof ELEMENTS | undefined {
  const { attributes, prefix } = FORMULA_LOCATIONS;
  let children = false;
  if (isFormulaElement(tag) && !tag.empty) {
    const formula = textOnly(text, tag);
    const next = text.indexOf("<", tag.after);
    children = formula === undefined && next !== -1 && text[next + 1] !== "/" && text.slice(tag.after, next).trim() === "";
    if (formula === undefined && !children) return FORMULA_MARKUP;
    if (formula !== undefined && isExternalFormula(formula)) return EXTERNAL_FORMULA;
  }
  for (const [name, value] of tag.attributes) {
    const local = localName(name).toLowerCase();
    if ((attributes.has(local) || local.startsWith(prefix)) && isExternalFormula(value)) return EXTERNAL_FORMULA;
  }
  return children ? ELEMENTS : undefined;
}

/** PowerPoint hyperlink actions that only move within the show or play its media (before any `?`). */
const SAFE_ACTIONS = new Set(["ppaction://hlinkshowjump", "ppaction://hlinksldjump", "ppaction://noaction", "ppaction://customshow", "ppaction://media"]);
const UNSAFE_ACTION: Refusal = { code: "external-link", message: "has a hyperlink action that runs a program, macro, object or file" };
const ACTION_ATTRIBUTES: ReadonlySet<string> = new Set(["action"]);

/** The refusal for a PowerPoint hyperlink whose `action` is not in SAFE_ACTIONS; one without an action is a plain hyperlink. */
function actionRefusal(tag: Tag): Refusal | undefined {
  if (tag.local === "hyperlink" || !HYPERLINK_TAGS.has(tag.local)) return undefined;
  if (repeatsLocal(tag.attributes, ACTION_ATTRIBUTES)) return TWO_NAMES;
  const action = attribute(tag.attributes, "action");
  if (action === undefined || action === "") return undefined;
  return SAFE_ACTIONS.has(action.split("?")[0]?.toLowerCase() ?? "") ? undefined : UNSAFE_ACTION;
}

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
  return checkPackage(bytes, extension, type, { remaining: inflateBytes }, 0);
}

/** `checkOffice` for a package `depth` packages deep, drawing on a budget an embedding package shares. */
function checkPackage(bytes: Uint8Array, extension: string, type: UploadType, budget: { remaining: number }, depth: number): Refusal | undefined {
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
  const read = (entry: ZipEntry): Uint8Array | Refusal => {
    const content = readEntry(bytes, entry, budget.remaining);
    if (!content.ok) {
      return content.problem === "too-large"
        ? { code: "inflate-limit", message: `${extension} expands past the check limit` }
        : { code: "malformed-package", message: `${extension} has a damaged part` };
    }
    budget.remaining -= content.bytes.length;
    return content.bytes;
  };
  const manifest = odf ? odfManifest(entries, read) : new Map<string, string>();
  if (!(manifest instanceof Map)) return manifest.message.startsWith(`${extension} `) ? manifest : named(manifest);
  // How each part is checked: in OOXML by its declared content type and place; in ODF, XML or raster by extension, then by content (see below).
  const parts = new Map<string, { readonly entry: ZipEntry; readonly kind: PartKind | undefined; readonly type: string | undefined }>();
  for (const entry of entries) {
    const part = partOf(entry);
    if (part.folder) continue;
    const name = entry.name.toLowerCase();
    // An ODF svg member is checked as svg, an rdf one (manifest.rdf) as XML; any other must be a known picture (see below). Only OOXML has relationship parts.
    let kind: PartKind | undefined = part.ext === "xml" || (!odf && part.ext === "rels") || (odf && part.ext === "rdf") ? "xml" : RASTER.has(part.ext) ? "image" : odf && part.ext === "svg" ? "svg" : undefined;
    let type: string | undefined;
    if (declared !== undefined && name !== "[content_types].xml") {
      type = declared.overrides.get(`/${name}`) ?? declared.defaults.get(part.ext);
      if (type === undefined) return named(part.embedded ? NOT_RASTER : UNDECLARED);
      // A reader renders a part by its declared type, so svg under another name would skip the svg check.
      if (SVG_TYPE.test(type) && part.ext !== "svg") return named(TYPE_CONFLICT);
      kind = ooxmlKind(name, part.ext, type, part.embedded);
      if (kind === undefined) return named(part.embedded ? NOT_RASTER : PART_TYPE);
      // A relationship part is read as relationships whatever its type, so it must declare that type.
      if (isRelationshipPart(name, odf) && type !== RELATIONSHIPS_TYPE) return named(PART_TYPE);
    }
    // Likewise an ODF member the manifest declares svg.
    if (SVG_TYPE.test(manifest.get(name) ?? "") && part.ext !== "svg") return named(TYPE_CONFLICT);
    parts.set(name, { entry, kind, type });
  }
  // Relationships first, so each part knows which of its ids name external hyperlinks.
  const mains: string[] = [];
  const hyperlinks = new Map<string, ReadonlySet<string>>();
  const targetedBy = new Map<string, Set<string>>();
  for (const [name, { entry }] of parts) {
    if (!isRelationshipPart(name, odf)) continue;
    const content = read(entry);
    if (!(content instanceof Uint8Array)) return content;
    const text = xmlText(content);
    const relationships = text === undefined ? undefined : readRelationships(text);
    if (relationships === undefined) return named(UNREADABLE);
    const source = sourceOf(name) ?? "";
    const base = source.slice(0, source.lastIndexOf("/") + 1);
    const ids = new Set(hyperlinks.get(source));
    const seenIds = new Set<string>();
    for (const relationship of relationships) {
      if (seenIds.has(relationship.id)) return named(DUPLICATE);
      seenIds.add(relationship.id);
      if (relationship.external && relationship.kind !== "hyperlink") return named(EXTERNAL_LINK);
      const object = OBJECT_TYPES.get(relationship.kind);
      if (object !== undefined) return named(object);
      if (relationship.external) {
        if (!isSafeLink(relationship.target, false)) return named(UNSAFE_LINK);
        ids.add(relationship.id);
        continue;
      }
      // A target inside the package loads a part checked here, or nothing when it dangles.
      const target = resolveInside(base, relationship.target, true);
      if (target === undefined) return named(OUTSIDE);
      if (source === "" && relationship.kind === "officedocument") mains.push(target);
      if (parts.has(target) && !fitsLink(parts.get(target)?.kind, relationship.kind)) return named(LINK_KIND);
      targetedBy.set(target, (targetedBy.get(target) ?? new Set()).add(relationship.kind));
    }
    if (source !== "" && ids.size > 0) hyperlinks.set(source, ids);
  }
  for (const [name, { entry, kind: listedKind, type }] of parts) {
    let kind = listedKind;
    if (kind === "printer" || kind === "font") continue;
    if (kind === "origin") {
      if (entry.size !== 0) return named(PART_TYPE);
      continue;
    }
    if (kind === "package" && ![...(targetedBy.get(name) ?? [])].some((link) => link === "package")) return named(NOT_RASTER);
    if (kind === "package" && depth >= MAX_PACKAGE_DEPTH) return named(NESTED_PACKAGE);
    const content = read(entry);
    if (!(content instanceof Uint8Array)) return content;
    // A reader sniffs an ODF member's content: one of no checked kind passes only as a known image or metafile, and an XML one (UTF-8, or refused below) holding an svg start tag is checked as svg.
    if (odf && kind === undefined && name !== "mimetype" && !isKnownPicture(content)) return named(OPAQUE_MEMBER);
    if (odf && kind === "xml" && mentionsSvg(Buffer.from(content).toString("utf8"))) kind = "svg";
    if (kind === undefined) continue;
    const part = partOf(entry);
    if (kind === "package") {
      const packageType = UPLOAD_TYPES[part.ext];
      if (packageType === undefined) return named(NOT_RASTER);
      const inner = checkPackage(content, part.ext, packageType, budget, depth + 1);
      if (inner !== undefined) return named({ code: inner.code, message: `embeds a ${part.ext} that is refused: ${inner.message}` });
      continue;
    }
    if (kind === "image" || kind === "media") {
      const signature = TYPED_IMAGES.get(part.ext)?.signature ?? UPLOAD_TYPES[SIGNATURE_OF.get(part.ext) ?? part.ext]?.signature;
      if (signature?.(content) !== true) return named(part.embedded ? NOT_RASTER : BAD_IMAGE);
      continue;
    }
    if (isRelationshipPart(name, odf)) continue;
    if (kind === "svg") {
      const refusal = svgPartRefusal(content);
      if (refusal !== undefined) return named(refusal);
    }
    const text = xmlText(content, kind === "svg" ? blankDoctype : undefined);
    const mode: LinkMode = kind === "vml" || kind === "svg" ? kind : isCustomData(name, kind, type, targetedBy.get(name)) ? "data" : "xml";
    const refusal = text === undefined ? UNREADABLE : odf && kind !== "svg" ? odfPart(text, name, budget) : ooxmlPart(text, name, mode, hyperlinks.get(name));
    if (refusal !== undefined) return named(refusal);
    hyperlinks.delete(name);
  }
  // A hyperlink from a part not scanned here could be used as anything.
  if (hyperlinks.size > 0) return named(EXTERNAL_LINK);
  // Checked last, so a fixture missing its main part still shows any other refusal first.
  if (!odf && (mains.length !== 1 || parts.get(mains[0] ?? "")?.type !== type.main?.toLowerCase())) return named(NO_MAIN);
  return undefined;
}

const UNREADABLE: Refusal = { code: "malformed-package", message: "has an unreadable XML part" };
const RELATIONSHIPS_TYPE = "application/vnd.openxmlformats-package.relationships+xml";

/** Whether a part is an OPC relationship part: OOXML only, a `.rels` part in a `_rels` folder (see `sourceOf`). Any other `.rels` part is checked by its kind. */
function isRelationshipPart(name: string, odf: boolean): boolean {
  return !odf && sourceOf(name) !== undefined;
}
const DUPLICATE: Refusal = { code: "malformed-package", message: "declares a content type or relationship id twice" };
const NO_MAIN: Refusal = { code: "wrong-kind", message: "has no main part its package relationship names with its type" };
/** An element naming an attribute the check reads twice, under two prefixes. */
const TWO_NAMES: Refusal = { code: "malformed-package", message: "has an element naming one attribute twice" };
const FIELD_ATTRIBUTES: ReadonlySet<string> = new Set(["instr", "fldchartype"]);
const ODF_ATTRIBUTES: ReadonlySet<string> = new Set(["href"]);
const CONTENT_TYPE_ATTRIBUTES: ReadonlySet<string> = new Set(["extension", "partname", "contenttype"]);

/** An svg part without an `<svg>` root, or one holding what runs script in a browser (see `markupRefusal`). */
function svgPartRefusal(content: Uint8Array): Refusal | undefined {
  const text = Buffer.from(content).toString("utf8");
  if (!hasSvgRoot(text)) return BAD_IMAGE;
  const active = markupRefusal(text);
  return active === undefined ? undefined : { code: "active-content", message: `has an svg part that contains ${active}` };
}

/**
 * A complex field being read: its code so far, whether it was checked
 * since it last grew, whether its `separate` was seen, and its name
 * (see `firstWord`) once white space ends it.
 */
interface Field {
  code: string;
  state: "open" | "checked" | "grown";
  separated: boolean;
  name?: string;
  /** Code with no `begin` before it: checked where its scope ends, never open across it. */
  implicit?: boolean;
  /** The element its code comes from, `instrtext` or `delinstrtext`; one field never mixes them. */
  from?: string;
  /** The tracked changes it begins in (kind, author and date of each, outermost first, interned), 0 for none; its marks all lie in them. */
  readonly revision: number;
  /** The tracked-change element its begin lies in, 0 for none; its code lies there too, so rejecting one element never removes part of a field's head. */
  readonly beginIn: number;
}

/** WordprocessingML namespaces, transitional and strict: the only ones the `w` prefix may name. */
const WORD_NAMESPACES: ReadonlySet<string> = new Set(["http://schemas.openxmlformats.org/wordprocessingml/2006/main", "http://purl.oclc.org/ooxml/wordprocessingml/main"]);
/** Elements that make or hold a field's code. */
const FIELD_TAGS: ReadonlyMap<string, string> = new Map([
  ["fldchar", "w:fldChar"],
  ["fldsimple", "w:fldSimple"],
  ["instrtext", "w:instrText"],
  ["delinstrtext", "w:delInstrText"],
]);
/** The attributes field and tracked-change elements are read by, spelled exactly; Word ignores any other spelling, so an attribute with the same local name spelled otherwise is refused. */
const ATTRIBUTE_SPELLING: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
  ["fldchar", new Map([["fldchartype", "w:fldCharType"]])],
  ["fldsimple", new Map([["instr", "w:instr"]])],
  ...["ins", "del", "movefrom", "moveto"].map((local): [string, ReadonlyMap<string, string>] => [local, new Map([["author", "w:author"], ["date", "w:date"]])]),
]);
/** Elements holding a field's code as text; a tracked deletion's code becomes live when the deletion is rejected. */
const CODE_TAGS: ReadonlySet<string> = new Set(["instrtext", "delinstrtext"]);
/** Tracked changes: accepting or rejecting one drops or keeps all it holds. */
const REVISION_TAGS: ReadonlyMap<string, string> = new Map([
  ["ins", "w:ins"],
  ["del", "w:del"],
  ["movefrom", "w:moveFrom"],
  ["moveto", "w:moveTo"],
]);
/** Formula-named elements holding elements alone may nest this deep (an equation's fractions); deeper costs more than linear work to check. */
const MAX_ELEMENTS_ONLY_DEPTH = 64;
/** Formula text joined into enclosing formulas is read again at most this many times the part's length, plus JOIN_SLACK, so nesting costs linear work. */
const MAX_JOIN_FACTOR = 4;
const JOIN_SLACK = 65_536;
/** Tracked changes may nest this deep (a move holding a deletion); deeper is refused. */
const MAX_REVISION_DEPTH = 16;
/** `w:fldCharType` values, compared exactly: a reader may skip any other spelling, so treating it as a mark would misplace the field. */
const FIELD_CHAR_TYPES: ReadonlySet<string> = new Set(["begin", "separate", "end"]);
/** WordprocessingML elements whose content Word may replace or drop whole: a content control (bound ones are refilled on open) and a table cell (its row may be a tracked deletion). */
const SCOPE_TAGS: ReadonlySet<string> = new Set(["sdt", "tc"]);
/** A formula-named element holding elements alone: its depth (open element count) and the text of its descendants outside other formula elements. */
interface ElementsOnly {
  readonly depth: number;
  text: string;
}
/** Spreadsheet elements that link another workbook or a DDE or OLE source, in any part. */
const LINK_ELEMENTS: ReadonlySet<string> = new Set(["ddelink", "olelink", "externalbook"]);
const FIELD_MARKUP: Refusal = { code: "field", message: "contains a field in markup the check cannot read" };

/** A field scope: the fields open outside it, the innermost of them (from any enclosing scope), their count, and the element depth at which it ends. */
interface Scope {
  readonly outer: Field[];
  readonly enclosing: Field | undefined;
  readonly outside: number;
  readonly depth: number;
}

/**
 * A refused field (a simple field's `instr`, or a complex field's
 * `instrText` or `delInstrText` runs joined from its `begin`, nested
 * fields apart, checked at its first `separate` and again at its `end` if
 * it grew; see `fieldRefusal`), an attached template, a workbook or DDE
 * link element, or an external hyperlink relationship in `hyperlinks`
 * named by anything but a hyperlink element's `id`. Word reads fields
 * from WordprocessingML alone and may drop or keep whole any other
 * element (a Markup Compatibility branch, an ignorable element, a
 * drawing), a content control and a table cell, so each is a scope: a
 * field begins and ends inside one, and no mark or code inside it
 * reaches a field open outside it. A field's marks and code all lie in
 * the tracked change it begins in (by kind, author and date), or in none,
 * and its code and the mark ending it in the begin's own element.
 * A field element must be a `w:` one, `w` must name one WordprocessingML
 * namespace throughout, code must be text alone, a formula-named element
 * holds text or elements but not both (their text joined is checked), and the
 * part is one root element whose elements nest (legacy `.vml` parts,
 * which Office writes loosely, are exempt and may hold no field).
 * Linear: each field is checked at most twice.
 */
function ooxmlPart(text: string, name: string, mode: LinkMode, hyperlinks: ReadonlySet<string> | undefined): Refusal | undefined {
  const base = name.slice(0, name.lastIndexOf("/") + 1);
  const loose = name.toLowerCase().endsWith(".vml");
  let fields: Field[] = [];
  const open: string[] = [];
  const scopes: Scope[] = [];
  const elementsOnly: ElementsOnly[] = [];
  /** Open tracked changes: depth and key, innermost last. */
  const revisions: { readonly depth: number; readonly key: number; readonly id: number }[] = [];
  /** Revision keys interned: (enclosing key, kind, author, date) to a small number, so a mark compares numbers whatever the attributes' length. */
  const revisionKeys = new Map<string, number>();
  let wordNamespace: string | undefined;
  let nextRevision = 0;
  let joined = 0;
  const joinBudget = MAX_JOIN_FACTOR * text.length + JOIN_SLACK;
  let previous = 0;
  let rootClosed = false;
  const check = (field: Field): Refusal | undefined => {
    if (field.state === "checked") return undefined;
    field.state = "checked";
    return fieldRefusal(field.code);
  };
  for (const tag of tags(text)) {
    if (tag === undefined) return UNREADABLE;
    const holder = elementsOnly.at(-1);
    if (holder !== undefined) {
      // A formula child's text, checked on its own, joins its parent's too: a reader may unwrap the child.
      const gap = text.slice(previous, tag.start);
      if (holder.depth === open.length && gap.trim() !== "") return FORMULA_MARKUP;
      holder.text += decodeXml(gap);
    }
    previous = tag.after;
    if (tag.end) {
      if (loose) continue;
      if (open.pop() !== tag.name) return UNREADABLE;
      if (holder?.depth === open.length + 1) {
        elementsOnly.pop();
        joined += holder.text.length;
        if (joined > joinBudget) return FORMULA_MARKUP;
        // Tested as written too: how a reader pairs quotes across pieces is unknown.
        if (isExternalFormula(holder.text, true)) return EXTERNAL_FORMULA;
        const parent = elementsOnly.at(-1);
        if (parent !== undefined) parent.text += holder.text;
      }
      if (revisions.at(-1)?.depth === open.length) revisions.pop();
      if (open.length === 0) rootClosed = true;
      const scope = scopes.at(-1);
      if (scope !== undefined && scope.depth === open.length) {
        for (const field of fields) {
          if (field.implicit !== true) return FIELD_MARKUP;
          const found = check(field);
          if (found !== undefined) return found;
        }
        fields = scope.outer;
        scopes.pop();
      }
      continue;
    }
    if (!loose && rootClosed) return UNREADABLE;
    for (const [attributeName, value] of tag.attributes) {
      if (attributeName === "xmlns:w" && (!WORD_NAMESPACES.has(value) || (wordNamespace ??= value) !== value)) return FIELD_MARKUP;
    }
    const prefix = tag.name.includes(":") ? tag.name.slice(0, tag.name.indexOf(":")) : "";
    const exact = FIELD_TAGS.get(tag.local);
    if (exact !== undefined && (tag.name !== exact || loose)) return FIELD_MARKUP;
    const revisionName = prefix.toLowerCase() === "w" ? REVISION_TAGS.get(tag.local) : undefined;
    const spelling = exact !== undefined || revisionName !== undefined ? ATTRIBUTE_SPELLING.get(tag.local) : undefined;
    if (spelling !== undefined) {
      if (repeatsLocal(tag.attributes, spelling)) return TWO_NAMES;
      if (tag.names.some((name) => !isNamespaceDeclaration(name) && (spelling.get(localName(name).toLowerCase()) ?? name) !== name)) return FIELD_MARKUP;
    }
    if (revisionName !== undefined && tag.name !== revisionName) return FIELD_MARKUP;
    if (LINK_ELEMENTS.has(tag.local)) return EXTERNAL_WORKBOOK;
    if (!tag.empty && !loose) {
      if (revisionName !== undefined) {
        if (revisions.length >= MAX_REVISION_DEPTH) return FIELD_MARKUP;
        const tuple = [String(revisions.at(-1)?.key ?? 0), tag.local, attribute(tag.attributes, "author"), attribute(tag.attributes, "date")].join("\u0000");
        const key = revisionKeys.get(tuple) ?? revisionKeys.size + 1;
        revisionKeys.set(tuple, key);
        revisions.push({ depth: open.length, key, id: (nextRevision += 1) });
      }
      if (prefix !== "w" || SCOPE_TAGS.has(tag.local)) {
        const scope = scopes.at(-1);
        scopes.push({ outer: fields, enclosing: fields.at(-1) ?? scope?.enclosing, outside: fields.length + (scope?.outside ?? 0), depth: open.length });
        fields = [];
      }
      open.push(tag.name);
    }
    if (open.length === 0) rootClosed = true;
    const refusal = mode === "data" ? undefined : linkRefusal(tag, base, mode);
    if (refusal !== undefined) return refusal;
    if (hyperlinks !== undefined) {
      for (const [name, value] of tag.attributes) {
        if (hyperlinks.has(value.trim()) && !(localName(name) === "id" && HYPERLINK_TAGS.has(tag.local))) return EXTERNAL_LINK;
      }
    }
    if (tag.local === "attachedtemplate") return EXTERNAL_LINK;
    // Mail merge names its data source in attribute values (an OLE DB connection string, a query), not only by relationship.
    if (tag.local === "mailmerge") return EXTERNAL_DATA;
    const action = actionRefusal(tag);
    if (action !== undefined) return action;
    const formula = mode === "data" ? undefined : formulaRefusal(text, tag);
    if (formula === ELEMENTS) {
      if (loose) return FORMULA_MARKUP;
      if (elementsOnly.length >= MAX_ELEMENTS_ONLY_DEPTH) return FORMULA_MARKUP;
      elementsOnly.push({ depth: open.length, text: "" });
    } else if (formula !== undefined) {
      return formula;
    }
    if ((tag.local === "fldchar" || tag.local === "fldsimple") && repeatsLocal(tag.attributes, FIELD_ATTRIBUTES)) return TWO_NAMES;
    const kind = tag.local === "fldchar" ? (attribute(tag.attributes, "fldchartype") ?? "") : undefined;
    if (kind !== undefined && !FIELD_CHAR_TYPES.has(kind)) return FIELD_MARKUP;
    const scope = scopes.at(-1);
    /** The field open in an enclosing scope that a mark or code here would reach, when this scope has none open. */
    const across = fields.length === 0 ? scope?.enclosing : undefined;
    const revision = revisions.at(-1)?.key ?? 0;
    const element = revisions.at(-1)?.id ?? 0;
    const marksTop = CODE_TAGS.has(tag.local) || (kind !== undefined && kind !== "begin");
    if (across !== undefined && marksTop) return FIELD_MARKUP;
    if (marksTop && fields.length > 0 && fields.at(-1)?.revision !== revision) return FIELD_MARKUP;
    if (tag.local === "fldsimple" || kind === "begin") {
      const outer = fields.at(-1) ?? across;
      // A field inside another's code could supply its name or arguments; only comparing and computing fields may hold one.
      if (outer !== undefined && !outer.separated && !NESTING_FIELDS.has(outer.name ?? "")) return NESTED_FIELD;
    }
    const simple = tag.local === "fldsimple" ? fieldRefusal(attribute(tag.attributes, "instr") ?? "") : undefined;
    if (simple !== undefined) return simple;
    if (kind !== undefined) {
      if (kind === "begin" && fields.length + (scope?.outside ?? 0) >= MAX_FIELD_DEPTH) return DEEP_FIELD;
      if (kind === "begin") fields.push({ code: "", state: "open", separated: false, revision, beginIn: element });
      const top = fields.at(-1);
      // The mark ending a field's code lies in the begin's tracked-change element too: rejecting another element must not join the code to what follows.
      if (top !== undefined && (kind === "separate" || (kind === "end" && !top.separated)) && top.beginIn !== element) return FIELD_MARKUP;
      if (top !== undefined && (kind === "end" || (kind === "separate" && top.state === "open"))) {
        const found = check(top);
        if (found !== undefined) return found;
      }
      if (kind === "separate" && top !== undefined) top.separated = true;
      if (kind === "end") fields.pop();
    }
    if (CODE_TAGS.has(tag.local) && !tag.empty) {
      const run = textOnly(text, tag);
      if (run === undefined) return FIELD_MARKUP;
      const top: Field = fields.at(-1) ?? { code: "", state: "open", separated: false, implicit: true, revision, beginIn: element };
      if (fields.length === 0) fields.push(top);
      if ((top.from ??= tag.local) !== tag.local) return FIELD_MARKUP;
      if (top.beginIn !== element) return FIELD_MARKUP;
      if (top.code.length <= MAX_FIELD_CODE) {
        // Leading white space is dropped as it comes, so a field of spaces costs nothing to check.
        const added = top.code === "" ? run.trimStart() : run;
        const code = top.code + added;
        if (top.name === undefined && (code.startsWith("=") || (code !== "" && /\s/u.test(added)))) top.name = firstWord(code) || EMPTY_NAME;
        top.code = code.length > MAX_FIELD_CODE ? code.slice(0, MAX_FIELD_CODE + 1) : code;
        if (top.state === "checked") top.state = "grown";
      }
    }
  }
  if (open.length > 0) return UNREADABLE;
  for (const field of fields) {
    const found = check(field);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** A field code's name: its first token, lowercase, "" for none or an empty one; a formula (`=2+3`) is named `=`. */
function firstWord(code: string): string {
  const word = fieldTokens(code).next().value?.text.toLowerCase() ?? "";
  return word.startsWith("=") ? "=" : word;
}

/**
 * Why a field code is refused: a name not on SAFE_FIELDS (DDE, remote
 * loads and macro buttons with their own reason); FILENAME with the path
 * switch; ADDIN with a payload linking to anything but http or https
 * (see `webLinksOnly`; Word never loads or runs the payload, only the
 * add-in reads it); a HYPERLINK refused by `hyperlinkRefusal`; or a code longer than
 * MAX_FIELD_CODE. Only a code of white space is an empty field and
 * passes; an empty or quoted-empty first token refuses.
 */
function fieldRefusal(code: string): Refusal | undefined {
  if (code.length > MAX_FIELD_CODE) return UNKNOWN_FIELD;
  const tokens = [...fieldTokens(code)];
  const first = tokens[0]?.text.toLowerCase();
  if (first === undefined) return undefined;
  const name = first.startsWith("=") ? "=" : first;
  if (name === "") return UNKNOWN_FIELD;
  if (!SAFE_FIELDS.has(name)) return REFUSED_FIELDS.get(name) ?? UNKNOWN_FIELD;
  const rest = tokens.slice(1);
  if (name === "hyperlink") return hyperlinkRefusal(rest);
  if (name === "filename" && rest.some((token) => token.kind === "switch" && token.text.toLowerCase() === "p")) return UNKNOWN_FIELD;
  if (name === "addin" && !webLinksOnly(code)) return UNSAFE_LINK;
  return undefined;
}

/** Decoding passes of an ADDIN payload; a payload still changing after them, or still holding an XML reference, is refused. */
const MAX_DECODE_PASSES = 3;
/** An XML character or entity reference, refused when it survives decoding. */
const XML_REFERENCE = /&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z]+);/u;
/** JSON escapes undone before the scan; `\uXXXX` and `\/` are undone while decoding. */
const JSON_ESCAPES: Readonly<Record<string, string>> = { t: "\t", n: "\n", r: "\r", b: "\b", f: "\f", "\\": "\\" };
/** Zero-width characters, deleted with every C0 control before the scan so they cannot split a scheme. */
const ZERO_WIDTH = new Set([0x200b, 0x200c, 0x200d, 0x2060, 0xfeff]);
/** An http or https link, removed from a decoded payload before the check; it ends at white space, quotes, brackets and list punctuation. */
const WEB_LINK = /https?:\/\/[^\s"'<>`|{}[\](),;\\]*/giu;
/** Characters of a URL scheme. */
const SCHEME_CHAR = /[a-z0-9+.-]/iu;
/** Schemes refused before a ":" anywhere in a payload, besides any ending in "ms-..." (checked apart). */
const REFUSED_SCHEMES = ["javascript", "vbscript", "file", "data", "mhtml", "res", "its", "search-ms"];

/** One decoding pass: XML references, JSON `\uXXXX` and `\/` escapes, percent escapes, then NFKC. */
function decodeOnce(text: string): string {
  return decodeXml(text)
    .replace(/\\u([0-9a-f]{4})/giu, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replaceAll("\\/", "/")
    .replace(/%([0-9a-f]{2})/giu, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .normalize("NFKC");
}

/**
 * Whether an ADDIN payload links only to http or https. Deny by default:
 * the code is decoded (see `decodeOnce`) MAX_DECODE_PASSES times and
 * refused if another pass would change it or an XML reference remains;
 * then JSON escapes are undone, and the scan runs twice, with C0 controls and
 * ZERO_WIDTH characters deleted and with them replaced by spaces (so a
 * link cannot swallow what follows one), each after every WEB_LINK is
 * removed; either refusing refuses. What remains must hold no `\\` or
 * `//`, no scheme followed by optional white space and `/` or `\`, and no
 * REFUSED_SCHEMES name or `ms-` scheme before `:`, anywhere and in any case,
 * and no other scheme (a run starting with a letter) whose `:` is followed
 * by anything but white space, so `mailto:` refuses and prose `Note: x`
 * passes. Each `:` is judged by
 * the run of scheme characters before it, so the scan is linear.
 */
function webLinksOnly(code: string): boolean {
  let text = code;
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass += 1) text = decodeOnce(text);
  if (decodeOnce(text) !== text || XML_REFERENCE.test(text)) return false;
  text = text.replace(/\\([tnrbf\\])/gu, (_, escape: string) => JSON_ESCAPES[escape] ?? "");
  const invisible = (replacement: string): string => text.replace(/[^ -~]/gu, (char) => (char.charCodeAt(0) < 0x20 || ZERO_WIDTH.has(char.charCodeAt(0)) ? replacement : char));
  return schemesSafe(invisible("")) && schemesSafe(invisible(" "));
}

/** Whether `text`, with every WEB_LINK removed, holds no `\\`, no `//`, and no refused scheme (see `webLinksOnly`). */
function schemesSafe(decoded: string): boolean {
  const text = decoded.replace(WEB_LINK, " ");
  if (text.includes("\\\\") || text.includes("//")) return false;
  for (let colon = text.indexOf(":"); colon !== -1; colon = text.indexOf(":", colon + 1)) {
    let begin = colon;
    while (begin > 0 && SCHEME_CHAR.test(text.charAt(begin - 1))) begin -= 1;
    const run = text.slice(begin, colon).toLowerCase();
    if (run.includes("ms-") || REFUSED_SCHEMES.some((scheme) => run.endsWith(scheme))) return false;
    // Any other scheme (a letter-led run with no space after its ":"), mailto included, is not a web link.
    if (/^[a-z]/iu.test(run) && colon + 1 < text.length && !/\s/u.test(text.charAt(colon + 1))) return false;
    let after = colon + 1;
    while (after < text.length && /\s/u.test(text.charAt(after))) after += 1;
    const slash = text.charAt(after) === "/" || text.charAt(after) === "\\";
    if (slash && /[a-z]/iu.test(run)) return false;
  }
  return true;
}

/**
 * Why a HYPERLINK's arguments are refused: a switch other than `\l`,
 * `\m`, `\n`, `\o` or `\t`; a target that is not a safe link (see
 * `isSafeLink`); or no target, or an empty one, without a bookmark named
 * by `\l`.
 */
function hyperlinkRefusal(tokens: readonly FieldToken[]): Refusal | undefined {
  let target: string | undefined;
  let bookmark = "";
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined) break;
    if (token.kind !== "switch") {
      target ??= token.text;
      continue;
    }
    const name = token.text.toLowerCase();
    if (!HYPERLINK_SWITCHES.has(name)) return UNSAFE_LINK;
    if (!HYPERLINK_ARGUMENT_SWITCHES.has(name)) continue;
    i += 1;
    const argument = tokens[i];
    if (argument === undefined || argument.kind === "switch") return UNSAFE_LINK;
    if (name === "l") bookmark = argument.text;
  }
  if (target === undefined || target === "") return bookmark.trim() === "" ? UNSAFE_LINK : undefined;
  return isSafeLink(target) ? undefined : UNSAFE_LINK;
}

/** One token of a field code: a switch (its name, backslash dropped), or an argument (quoted or plain, escapes undone). */
interface FieldToken {
  readonly kind: "switch" | "argument";
  readonly text: string;
}

/**
 * A field code's tokens, read lazily as Word reads them: white space
 * apart; a quoted argument runs to the next unescaped quote; a token
 * that starts with a backslash and a letter, `*`, `#`, `@` or `!` is a
 * switch running to white space or a quote; any other token is a plain
 * argument running to white space or a quote. In arguments `\\` is one
 * backslash, and in quoted ones `\"` is a quote.
 */
function* fieldTokens(code: string): Generator<FieldToken, void, undefined> {
  let i = 0;
  for (;;) {
    while (i < code.length && isSpace(code, i)) i += 1;
    if (i >= code.length) return;
    const quoted = code[i] === '"';
    if (!quoted && code[i] === "\\" && /[\p{L}*#@!]/u.test(code.charAt(i + 1))) {
      const start = i + 1;
      while (i < code.length && code[i] !== '"' && !isSpace(code, i)) i += 1;
      yield { kind: "switch", text: code.slice(start, i) };
      continue;
    }
    if (quoted) i += 1;
    const parts: string[] = [];
    let from = i;
    while (i < code.length && code[i] !== '"' && (quoted || !isSpace(code, i))) {
      if (code[i] === "\\" && (code[i + 1] === "\\" || (quoted && code[i + 1] === '"'))) {
        parts.push(code.slice(from, i));
        i += 1;
        from = i;
      }
      i += 1;
    }
    parts.push(code.slice(from, i));
    if (quoted) i += 1;
    yield { kind: "argument", text: parts.join("") };
  }
}

/** Whether `code[i]` is white space: ASCII by its code, anything else as `\s` reads it. */
function isSpace(code: string, i: number): boolean {
  const c = code.charCodeAt(i);
  return c < 0x80 ? c === 0x20 || (c >= 0x09 && c <= 0x0d) : /\s/u.test(code.charAt(i));
}

/** Whether a part of `kind` may be the target of a relationship of type `link`: XML of any, the others only of their own types. */
function fitsLink(kind: PartKind | undefined, link: string): boolean {
  if (kind === undefined) return false;
  // An embedded package is opened as one, so a package relationship fits nothing else.
  if (link === "package") return kind === "package";
  if (kind === "xml" || kind === "vml") return !IMAGE_LINKS.has(link);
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
 * plugin element (any prefix), a hyperlink (`a`) whose `href` is not a
 * safe link (see `isSafeLink`), an `href` outside the package on anything
 * else, an OLE media type or a script link, or inline image data
 * (`binary-data`) that is not a known picture (see `inlineRefusal`).
 */
function odfPart(text: string, name: string, budget: { remaining: number }): Refusal | undefined {
  /** Offset just past an open `binary-data` start tag; its next tag must be its end tag. */
  let inline: number | undefined;
  for (const tag of tags(text)) {
    if (tag === undefined) return UNREADABLE;
    if (inline !== undefined) {
      if (!tag.end || tag.local !== "binary-data") return INLINE_IMAGE;
      const refusal = inlineRefusal(text.slice(inline, text.indexOf("<", inline)), budget);
      if (refusal !== undefined) return refusal;
      inline = undefined;
      continue;
    }
    if (tag.end) continue;
    const refusal = ODF_ELEMENTS.get(tag.local);
    if (refusal !== undefined) return refusal;
    const formula = formulaRefusal(text, tag);
    if (formula !== undefined) return formula === ELEMENTS ? FORMULA_MARKUP : formula;
    if (tag.local === "binary-data" && !tag.empty) inline = tag.after;
    if (repeatsLocal(tag.attributes, ODF_ATTRIBUTES)) return TWO_NAMES;
    const href = attribute(tag.attributes, "href");
    if (href === undefined) continue;
    if (tag.local === "a") {
      if (!isSafeLink(href)) return UNSAFE_LINK;
      continue;
    }
    if (name === "meta.xml" && tag.local === "template" ? !isTemplateHref(href) : resolveInside("", href) === undefined) return OUTSIDE;
  }
  if (inline !== undefined) return INLINE_IMAGE;
  const decoded = decodeXml(text).toLowerCase();
  if (decoded.includes("vnd.sun.star.oleobject")) return NOT_RASTER;
  return decoded.includes("vnd.sun.star.script:") ? EVENTS : undefined;
}

const INLINE_IMAGE: Refusal = { code: "part-type", message: "holds inline image data that is not a known image or metafile" };
const INLINE_LIMIT: Refusal = { code: "inflate-limit", message: "expands past the check limit" };

/**
 * Inline image data a reader decodes and sniffs, held to the packaged
 * member rule: the text of a `binary-data` element, XML white space
 * dropped, must be canonical base64 (see `decodeBase64`) of an empty, known
 * raster or metafile picture (see `isKnownPicture`); its decoded bytes are
 * charged to `budget`.
 */
function inlineRefusal(raw: string, budget: { remaining: number }): Refusal | undefined {
  const encoded = decodeXml(raw).replace(/[\t\n\r ]/gu, "");
  if (Math.floor((encoded.length * 3) / 4) > budget.remaining) return INLINE_LIMIT;
  const bytes = decodeBase64(encoded);
  if (bytes === undefined) return INLINE_IMAGE;
  budget.remaining -= bytes.length;
  return isKnownPicture(bytes) ? undefined : INLINE_IMAGE;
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
  const folders = segments.slice(0, -1);
  if (base.startsWith("vba") && ext === "bin") return { code: "macro", message: "contains a VBA macro project" };
  if (odf && folders.some((folder) => ODF_SCRIPTS.has(folder))) return { code: "macro", message: "contains macros" };
  if (folders.includes("macrosheets")) return { code: "macro", message: "contains Excel 4.0 macro sheets" };
  if (folders.includes("webextensions")) return ADD_IN;
  if (segments.includes("activex")) return { code: "activex", message: "contains ActiveX controls" };
  if (folders.includes("externallinks")) return EXTERNAL_WORKBOOK;
  if (!odf && (folders.includes("querytables") || base === "connections.xml")) return EXTERNAL_DATA;
  if (embedded && !RASTER.has(ext) && (odf || !EMBEDDED_PACKAGES.has(ext))) return NOT_RASTER;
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
  if (folded.includes(".addin.")) return { code: "macro", message: `${extension} declares an add-in` };
  if (folded.includes("webextension")) return { code: ADD_IN.code, message: `${extension} ${ADD_IN.message}` };
  if (folded.includes("activex")) return { code: "activex", message: `${extension} contains ActiveX controls` };
  if (folded.includes("externallink")) return { code: EXTERNAL_WORKBOOK.code, message: `${extension} ${EXTERNAL_WORKBOOK.message}` };
  if (folded.includes("spreadsheetml.connections") || folded.includes("spreadsheetml.querytable")) return { code: EXTERNAL_DATA.code, message: `${extension} ${EXTERNAL_DATA.message}` };
  if (type.main === undefined || !folded.includes(type.main.toLowerCase())) {
    return { code: "wrong-kind", message: `${extension} does not declare a ${extension} main part` };
  }
  const defaults = new Map<string, string>();
  const overrides = new Map<string, string>();
  const contentType = (attributes: ReadonlyMap<string, string>): string => (attribute(attributes, "contenttype") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  for (const tag of tags(text)) {
    if (tag === undefined) return unreadable;
    if (tag.end) continue;
    if (tag.local !== "default" && tag.local !== "override") continue;
    if (repeatsLocal(tag.attributes, CONTENT_TYPE_ATTRIBUTES)) return { code: TWO_NAMES.code, message: `${extension} ${TWO_NAMES.message}` };
    const declared = tag.local === "default" ? defaults : overrides;
    const key = (attribute(tag.attributes, tag.local === "default" ? "extension" : "partname") ?? "").trim().toLowerCase();
    if (declared.has(key)) return { code: DUPLICATE.code, message: `${extension} ${DUPLICATE.message}` };
    declared.set(key, contentType(tag.attributes));
  }
  return { defaults, overrides };
}

/** Lowercase member paths to the lowercase media types `META-INF/manifest.xml` declares for them; empty with no manifest; the refusal when it does not read. */
function odfManifest(entries: readonly ZipEntry[], read: (entry: ZipEntry) => Uint8Array | Refusal): Map<string, string> | Refusal {
  const listed = new Map<string, string>();
  const entry = entries.find((e) => e.name === "META-INF/manifest.xml");
  if (entry === undefined) return listed;
  const content = read(entry);
  if (!(content instanceof Uint8Array)) return content;
  const text = xmlText(content);
  const found = text === undefined ? undefined : startTags(text, "file-entry");
  if (found === undefined) return UNREADABLE;
  for (const attributes of found) {
    if (repeatsLocal(attributes, MANIFEST_ATTRIBUTES)) return TWO_NAMES;
    listed.set((attribute(attributes, "full-path") ?? "").toLowerCase(), (attribute(attributes, "media-type") ?? "").trim().toLowerCase());
  }
  return listed;
}

const MANIFEST_ATTRIBUTES: ReadonlySet<string> = new Set(["full-path", "media-type"]);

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
