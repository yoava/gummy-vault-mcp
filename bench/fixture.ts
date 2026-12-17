/**
 * Deterministic benchmark vault (TASK-003 AC-13): Markdown notes in 200
 * leaf folders, with frontmatter properties, frontmatter and inline tags,
 * and 5% under a folder a `filter=git-crypt` attribute covers, inside a
 * fresh git repository. The same seed writes the same bytes.
 */
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export const COMMON_WORD = "the";
export const RARE_WORD = "quokkaberry";

const AREAS = 20;
const TOPICS = 10;
/** Area 18 is hidden by a path limit; area 19 is covered by git-crypt. */
export const ARCHIVE = "archive";
export const CRYPT = "crypt";
const RARE_NOTES = 3;

const WORDS = [
  "the", "the", "the", "of", "and", "to", "in", "a", "note", "meeting", "plan", "draft", "review",
  "project", "budget", "design", "server", "garden", "recipe", "travel", "book", "idea", "task",
  "weekly", "summary", "question", "answer", "decision", "follow", "up", "with", "team", "client",
  "release", "schedule", "risk", "owner", "status", "update", "research", "reading", "list",
];
const STATUSES = ["draft", "active", "done"];
const PROJECTS = ["alpha", "beta", "gamma", "delta", "epsilon"];

export interface FixtureOptions {
  readonly notes?: number;
  readonly seed?: number;
}

export interface Fixture {
  /** The vault folder, a git work tree. */
  readonly root: string;
  readonly notes: number;
  readonly folders: number;
  /** Notes per class, for the record and for sanity checks. */
  readonly counts: Readonly<Record<"archive" | "crypt" | "sensitive" | "private" | "draft" | "unparseable" | "rare", number>>;
  readonly bytes: number;
}

/** Mulberry32: a small seeded generator, so the fixture reproduces. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pad = (n: number, width: number): string => String(n).padStart(width, "0");

function areaName(area: number): string {
  if (area === AREAS - 2) return ARCHIVE;
  if (area === AREAS - 1) return CRYPT;
  return `area-${pad(area, 2)}`;
}

/** Writes the vault under `dir`/vault and returns what it holds. */
export async function buildFixture(dir: string, options: FixtureOptions = {}): Promise<Fixture> {
  const total = options.notes ?? 10_000;
  const next = random(options.seed ?? 20261217);
  const pick = <T>(items: readonly T[]): T => {
    const item = items[Math.floor(next() * items.length)];
    if (item === undefined) throw new Error("empty list");
    return item;
  };
  const root = join(dir, "vault");
  await mkdir(root, { recursive: true });
  await run("git", ["-c", "core.hooksPath=/dev/null", "init", "-q", root]);
  await writeFile(join(root, ".gitattributes"), `${CRYPT}/** filter=git-crypt diff=git-crypt\n`);

  const folders = AREAS * TOPICS;
  const perFolder = Math.ceil(total / folders);
  const rare = new Set(Array.from({ length: RARE_NOTES }, (_, i) => Math.floor(((i + 0.5) * total) / (RARE_NOTES * 2))));
  const counts = { archive: 0, crypt: 0, sensitive: 0, private: 0, draft: 0, unparseable: 0, rare: 0 };
  let bytes = 0;
  for (let index = 0; index < total; index++) {
    const folder = Math.floor(index / perFolder);
    const area = areaName(Math.floor(folder / TOPICS));
    const path = join(root, area, `topic-${pad(folder % TOPICS, 2)}`);
    if (index % perFolder === 0) await mkdir(path, { recursive: true });

    const status = pick(STATUSES);
    const sensitive = next() < 0.02;
    const isPrivate = next() < 0.01;
    const unparseable = next() < 0.005;
    const tags = [`project/${pick(PROJECTS)}`, ...(next() < 0.3 ? [pick(PROJECTS)] : [])];
    const front = [
      "---",
      `title: Note ${pad(index, 5)}`,
      `status: ${status}`,
      `priority: ${String(1 + Math.floor(next() * 5))}`,
      ...(sensitive ? ["sensitive: true"] : []),
      ...(unparseable ? [`status: ${status}`] : []),
      `tags: [${tags.join(", ")}]`,
      "---",
    ];
    const body: string[] = [`# Note ${pad(index, 5)}`, ""];
    const paragraphs = 3 + Math.floor(next() * 6);
    for (let p = 0; p < paragraphs; p++) {
      const words = Array.from({ length: 20 + Math.floor(next() * 40) }, () => pick(WORDS));
      if (next() < 0.2) words.push(`#topic/${pick(WORDS)}`);
      if (p === 0 && isPrivate) words.push("#private");
      if (p === 1 && rare.has(index)) words.push(RARE_WORD);
      body.push(words.join(" "), "");
    }
    const text = [...front, ...body].join("\n");
    await writeFile(join(path, `note-${pad(index, 5)}.md`), text);
    bytes += Buffer.byteLength(text);
    if (area === ARCHIVE) counts.archive++;
    if (area === CRYPT) counts.crypt++;
    if (sensitive) counts.sensitive++;
    if (isPrivate) counts.private++;
    if (status === "draft") counts.draft++;
    if (unparseable) counts.unparseable++;
    if (rare.has(index)) counts.rare++;
  }
  return { root, notes: total, folders, counts, bytes };
}
