import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Audit, AuditRecord } from "./contracts.js";
import { createAccessAuthenticator } from "./auth/access.js";
import { AUD, mint, TEAM, teamKeys, type Signer } from "./auth/testing.js";
import { postMcp } from "./http/testing.js";
import { startServer, type RunningServer } from "./server.js";
import { cleanPdf, docx, odf, packageRels, pdf, SAMPLES, zip } from "./upload/testing.js";
import { BAD_BASE64, MOVED_CONTENT } from "./view/write-view.js";
import { wiring, type Closable } from "./wiring.js";

const UPLOAD_BYTES = 65_536;
const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const NOT_FOUND = { isError: true, content: [{ type: "text", text: "not found" }] };
const SVG = Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>');
const HTML = Buffer.from("<!doctype html><title>page</title><p>text</p>");
const ODT = "application/vnd.oasis.opendocument.text";
const DOCX_MAIN = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";
/** A docx holding `svg` as an image part, declared image/svg+xml. */
const svgDocx = (svg: string): Buffer =>
  zip([
    {
      name: "[Content_Types].xml",
      data: `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="svg" ContentType="image/svg+xml"/><Override PartName="/word/document.xml" ContentType="${DOCX_MAIN}"/></Types>`,
    },
    packageRels("word/document.xml"),
    { name: "word/document.xml", data: "<w:document/>" },
    { name: "word/media/image1.svg", data: svg },
  ]);

interface Reply {
  readonly result: { isError?: boolean; content: { type: string; text?: string; data?: string; resource?: { blob?: string } }[] };
  readonly text: string;
  readonly record: AuditRecord | undefined;
}

/** Uploads end to end through the MCP server over the real components; the resolver and writer run on Linux only. */
describe.skipIf(process.platform !== "linux")("PRD-001.R65 uploads end to end over a Unix socket", () => {
  let dir: string;
  let root: string;
  let socket: string;
  let auditFile: string;
  let key: Signer;
  let server: RunningServer;
  let audit: Audit & Closable;
  let view: Closable;
  let id = 0;

  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "gvm-uploads-")));
    root = join(dir, "vault");
    mkdirSync(join(root, "notes"), { recursive: true });
    mkdirSync(join(root, "attachments"), { recursive: true });
    mkdirSync(join(root, ".obsidian"), { recursive: true });
    writeFileSync(join(root, "notes", "a.md"), "alpha\n");
    writeFileSync(join(root, ".obsidian", "app.json"), "{}\n");
    writeFileSync(join(root, "attachments", "taken.png"), SAMPLES.png ?? "");
    socket = join(dir, "mcp.sock");
    auditFile = join(dir, "audit.jsonl");
    const configFile = join(dir, "config.yaml");
    writeFileSync(
      configFile,
      [
        `root: ${root}`,
        "types:",
        "  md: text/markdown",
        "  json: application/json",
        "  png: image/png",
        "  jpg: image/jpeg",
        "  gif: image/gif",
        "  webp: image/webp",
        "  pdf: application/pdf",
        "  docx: application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        `  odt: ${ODT}`,
        "  mp4: video/mp4",
        "  svg: image/svg+xml",
        "  html: text/html",
        "  htm: text/html",
        "  css: text/css",
        "uploadTypes: [png, jpg, gif, webp, pdf, docx, odt, svg, html]",
        "bounds:",
        `  uploadBytes: ${String(UPLOAD_BYTES)}`,
        "audit:",
        `  file: ${auditFile}`,
        `  keyFile: ${join(dir, "audit.key")}`,
        "http:",
        `  socket: ${socket}`,
        "cloudflare:",
        `  teamDomain: ${TEAM}`,
        `  audience: ${AUD}`,
        "writes: true",
        "principals:",
        `  alice: { issuer: "${TEAM}", subject: user-1 }`,
        `  bob: { issuer: "${TEAM}", subject: user-2 }`,
        "rules:",
        '  - { id: alice-all, files: { path: ["**"] }, allow: { alice: ["*"] } }',
        '  - { id: bob-attachments, files: { path: ["/attachments/"] }, allow: { bob: [list, create] } }',
        "",
      ].join("\n"),
      // Private: a load refuses a group-writable configuration, which the umask may leave (TASK-006 AC-4).
      { mode: 0o600 },
    );
    const team = await teamKeys();
    key = team.privateKey;
    const config = await wiring.loadConfig(configFile);
    audit = await wiring.audit(config);
    const opened = await wiring.tools(config, audit);
    view = opened;
    server = await startServer(config, {
      audit,
      tools: opened.tools,
      authenticate: createAccessAuthenticator({ teamDomain: TEAM, audience: AUD, keys: team.keys }),
      log: () => undefined,
    });
  });

  afterAll(async () => {
    await server.close();
    await view.close();
    await audit.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function auditText(): string {
    return readFileSync(auditFile, "utf8");
  }

  function auditLines(): AuditRecord[] {
    return auditText()
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as AuditRecord);
  }

  /** Calls one tool; checks it wrote exactly one audit line and returns both. */
  async function call(name: string, args: object, subject = "user-1"): Promise<Reply> {
    const before = auditLines().length;
    id += 1;
    const reply = await postMcp(socket, await mint(key, { sub: subject }), { id, method: "tools/call", params: { name, arguments: args } });
    expect(reply.status).toBe(200);
    const result = (JSON.parse(reply.body) as { result: Reply["result"] }).result;
    const written = auditLines().slice(before);
    expect(written).toHaveLength(1);
    return { result, text: result.content[0]?.text ?? "", record: written[0] };
  }

  const refusal = (text: string): Reply["result"] => ({ isError: true, content: [{ type: "text", text }] });

  it("PRD-001.R65: png, jpg, gif, webp, pdf, docx, odt, svg and html uploads are written, audited and read back byte for byte", async () => {
    const files: [string, Buffer, string][] = [
      ["attachments/image.png", SAMPLES.png ?? Buffer.alloc(0), "image/png"],
      ["attachments/photo.jpg", SAMPLES.jpg ?? Buffer.alloc(0), "image/jpeg"],
      ["attachments/anim.gif", SAMPLES.gif ?? Buffer.alloc(0), "image/gif"],
      ["attachments/pic.webp", SAMPLES.webp ?? Buffer.alloc(0), "image/webp"],
      ["attachments/paper.pdf", cleanPdf(), "application/pdf"],
      ["attachments/letter.docx", docx(), "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
      ["attachments/text.odt", odf(ODT), ODT],
      ["attachments/shape.svg", SVG, "image/svg+xml"],
      ["attachments/page.html", HTML, "text/html"],
    ];
    for (const [path, bytes, mediaType] of files) {
      const created = await call("create", { path, bytes: b64(bytes) });
      expect(created.result.isError, path).toBeUndefined();
      expect(JSON.parse(created.text)).toEqual({ path, revision: sha(bytes) });
      expect(created.record).toMatchObject({ event: "create", path, bytes: bytes.length, mediaType, outcome: "ok", reason: "ok" });
      expect(readFileSync(join(root, path))).toEqual(bytes);
      const read = await call("read", { path });
      const [first] = read.result.content;
      const served = first?.type === "text" ? Buffer.from(first.text ?? "", "utf8") : Buffer.from(first?.data ?? first?.resource?.blob ?? "", "base64");
      expect(served, path).toEqual(bytes);
    }
    // css, a text type, is still created from content.
    const css = await call("create", { path: "attachments/style.css", content: "body { color: red }\n" });
    expect(css.record).toMatchObject({ event: "create", mediaType: "text/css", outcome: "ok" });
  });

  it("PRD-001.R65: the audit log never holds upload content", () => {
    const text = auditText();
    for (const bytes of [SAMPLES.png, cleanPdf(), docx(), SVG, HTML]) expect(text).not.toContain(b64(bytes ?? Buffer.alloc(0)));
    expect(text).not.toContain("alert(1)");
  });

  it("PRD-001.R65: takes exactly one of content or bytes", async () => {
    const both = await call("create", { path: "attachments/both.png", content: "x", bytes: b64(SAMPLES.png ?? Buffer.alloc(0)) });
    expect(both.result).toEqual(refusal("invalid arguments"));
    expect(both.record).toMatchObject({ outcome: "invalid", reason: "invalid-content" });
    const neither = await call("create", { path: "attachments/neither.md" });
    expect(neither.result).toEqual(refusal("invalid arguments"));
    // Content for an upload type, or bytes for a type that is not one, names a type create does not write that way.
    expect((await call("create", { path: "attachments/text.png", content: "x" })).result).toEqual(NOT_FOUND);
    expect((await call("create", { path: "notes/bytes.md", bytes: b64(Buffer.from("x")) })).result).toEqual(NOT_FOUND);
  });

  it("PRD-001.R65: refuses bad base64, a signature mismatch and an upload past bounds.uploadBytes, writing nothing", async () => {
    const bad = await call("create", { path: "attachments/bad.png", bytes: "aGk" });
    expect(bad.result).toEqual(refusal(BAD_BASE64));
    expect(bad.record).toMatchObject({ outcome: "invalid", reason: "invalid-base64" });
    const mismatch = await call("create", { path: "attachments/png.jpg", bytes: b64(SAMPLES.png ?? Buffer.alloc(0)) });
    expect(mismatch.result).toEqual(refusal("content is not jpg: its signature does not match"));
    expect(mismatch.record).toMatchObject({ outcome: "invalid", reason: "upload-signature" });
    const big = Buffer.concat([SAMPLES.png ?? Buffer.alloc(0), Buffer.alloc(UPLOAD_BYTES)]);
    expect((await call("create", { path: "attachments/big.png", bytes: b64(big) })).result).toEqual(refusal("file limit reached"));
    const exact = Buffer.concat([SAMPLES.png ?? Buffer.alloc(0), Buffer.alloc(UPLOAD_BYTES - (SAMPLES.png?.length ?? 0))]);
    expect((await call("create", { path: "attachments/exact.png", bytes: b64(exact) })).result.isError).toBeUndefined();
    for (const path of ["bad.png", "png.jpg", "big.png"]) expect(() => readFileSync(join(root, "attachments", path))).toThrow();
  });

  it("PRD-001.R65: refuses macros, PDF JavaScript in an object stream, an svg without an <svg> root and html with a script, with the reason", async () => {
    const cases: [string, Buffer, string, string][] = [
      ["attachments/macro.docx", docx([{ name: "word/vbaProject.bin", data: "x" }]), "docx contains a VBA macro project", "upload-macro"],
      ["attachments/script.pdf", pdf({ objectStream: ["<< /S /JavaScript /JS (app.alert(1)) >>"] }), "pdf contains JavaScript", "upload-pdf-javascript"],
      ["attachments/fake.svg", Buffer.from("<html><svg/></html>"), "svg must have an <svg> root element", "upload-svg-root"],
      ["attachments/run.html", Buffer.from("<p>x</p><script>alert(1)</script>"), "html contains a script element", "upload-active-content"],
    ];
    for (const [path, bytes, message, reason] of cases) {
      const reply = await call("create", { path, bytes: b64(bytes) });
      expect(reply.result).toEqual(refusal(message));
      expect(reply.record).toMatchObject({ event: "create", outcome: "invalid", reason });
      expect(reply.record?.path).toBeUndefined();
    }
  });

  it("PRD-001.R65: a type outside uploadTypes, an existing name and an access-rule denial are refused", async () => {
    const mp4 = await call("create", { path: "attachments/clip.mp4", bytes: b64(SAMPLES.mp4 ?? Buffer.alloc(0)) });
    expect(mp4.result).toEqual(NOT_FOUND);
    expect(mp4.record).toMatchObject({ outcome: "unavailable", rule: "type" });
    const taken = await call("create", { path: "attachments/taken.png", bytes: b64(Buffer.concat([SAMPLES.png ?? Buffer.alloc(0), Buffer.from("new")])) });
    expect(taken.result).toEqual(refusal("already exists"));
    expect(readFileSync(join(root, "attachments", "taken.png"))).toEqual(SAMPLES.png);
    const denied = await call("create", { path: "notes/bob.png", bytes: b64(SAMPLES.png ?? Buffer.alloc(0)) }, "user-2");
    expect(denied.result).toEqual(NOT_FOUND);
    expect(denied.record).toMatchObject({ outcome: "unavailable", reason: "no-allow" });
    const allowed = await call("create", { path: "attachments/bob.png", bytes: b64(SAMPLES.png ?? Buffer.alloc(0)) }, "user-2");
    expect(allowed.result.isError).toBeUndefined();
  });

  it("PRD-001.R65, R37: nothing is created, edited, moved into or deleted under .obsidian/ (the dot-segment built-in)", async () => {
    const before = readFileSync(join(root, ".obsidian", "app.json"), "utf8");
    const revision = sha(Buffer.from(before));
    const replies = [
      await call("create", { path: ".obsidian/plugin.md", content: "x" }),
      await call("create", { path: ".obsidian/icon.png", bytes: b64(SAMPLES.png ?? Buffer.alloc(0)) }),
      await call("edit", { path: ".obsidian/app.json", revision, content: '{"x":1}' }),
      await call("move", { path: "notes/a.md", to: ".obsidian/a.md" }),
      await call("delete", { path: ".obsidian/app.json" }),
      await call("delete", { path: ".obsidian" }),
    ];
    for (const reply of replies) {
      expect(reply.result).toEqual(NOT_FOUND);
      expect(reply.record).toMatchObject({ outcome: "unavailable" });
    }
    // create and edit name the rule; move and delete refuse inside the writer's approval, without it.
    for (const reply of replies.slice(0, 3)) expect(reply.record?.rule).toBe("dot");
    expect(readFileSync(join(root, ".obsidian", "app.json"), "utf8")).toBe(before);
    expect(readFileSync(join(root, "notes", "a.md"), "utf8")).toBe("alpha\n");
    expect(() => readFileSync(join(root, ".obsidian", "icon.png"))).toThrow();
  });

  it("TASK-030 AC-4: an allowed inline image passes create, edit, move and an Office svg part, and a disallowed one refuses at each", async () => {
    const png = `data:image/png;base64,${b64(SAMPLES.png ?? Buffer.alloc(0))}`;
    const svg = "data:image/svg+xml;base64,PHN2Zy8+";
    const bad = "data:text/html;base64,PHA+eDwvcD4=";
    const page = (src: string): string => `<!doctype html><p><img src="${src}" alt=""></p>`;
    const inline = refusal("html contains an inline data URL that is not allowed here (src)");
    // create: an html upload.
    const good = page(png);
    const created = await call("create", { path: "attachments/inline.html", bytes: b64(Buffer.from(good)) });
    expect(created.result.isError).toBeUndefined();
    expect(readFileSync(join(root, "attachments", "inline.html"), "utf8")).toBe(good);
    const refusedCreate = await call("create", { path: "attachments/inline-bad.html", bytes: b64(Buffer.from(page(bad))) });
    expect(refusedCreate.result).toEqual(inline);
    expect(refusedCreate.record).toMatchObject({ event: "create", outcome: "invalid", reason: "upload-active-content" });
    // edit: the html file, now holding a png, gains an svg image; a disallowed one leaves it as it was.
    const appended = `${good}<img src="${svg}">`;
    expect((await call("edit", { path: "attachments/inline.html", revision: sha(Buffer.from(good)), append: `<img src="${svg}">` })).result.isError).toBeUndefined();
    const refusedEdit = await call("edit", { path: "attachments/inline.html", revision: sha(Buffer.from(appended)), append: `<img src="${bad}">` });
    expect(refusedEdit.result).toEqual(inline);
    expect(refusedEdit.record).toMatchObject({ event: "edit", outcome: "invalid", reason: "active-content" });
    expect(readFileSync(join(root, "attachments", "inline.html"), "utf8")).toBe(appended);
    // move: htm and html share a media type, so only the content check stands between them.
    writeFileSync(join(root, "attachments", "in.htm"), page(svg));
    writeFileSync(join(root, "attachments", "out.htm"), page(bad));
    expect((await call("move", { path: "attachments/in.htm", to: "attachments/in.html" })).result.isError).toBeUndefined();
    expect(readFileSync(join(root, "attachments", "in.html"), "utf8")).toBe(page(svg));
    const refusedMove = await call("move", { path: "attachments/out.htm", to: "attachments/out.html" });
    expect(refusedMove.result).toEqual(refusal(MOVED_CONTENT));
    expect(refusedMove.record).toMatchObject({ event: "move", outcome: "invalid", reason: "moved-content" });
    expect(readFileSync(join(root, "attachments", "out.htm"), "utf8")).toBe(page(bad));
    // An Office svg part: a docx upload whose svg image holds inline image data.
    const part = (href: string): Buffer =>
      svgDocx(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image width="1" height="1" xlink:href="${href}"/></svg>`);
    for (const [path, href] of [["attachments/png.docx", png], ["attachments/svg.docx", svg]] as const) {
      const bytes = part(href);
      expect((await call("create", { path, bytes: b64(bytes) })).result.isError, path).toBeUndefined();
      expect(readFileSync(join(root, path))).toEqual(bytes);
    }
    const refusedPart = await call("create", { path: "attachments/bad.docx", bytes: b64(part(bad)) });
    expect(refusedPart.result).toEqual(refusal("docx has an svg part that contains a data: URL"));
    expect(refusedPart.record).toMatchObject({ event: "create", outcome: "invalid", reason: "upload-active-content" });
    for (const path of ["inline-bad.html", "out.html", "bad.docx"]) expect(() => readFileSync(join(root, "attachments", path))).toThrow();
  });
});
