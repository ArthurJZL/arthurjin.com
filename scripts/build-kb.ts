/**
 * Build step: split kb/*.md into retrieval chunks and write src/kb.generated.json.
 *
 * Rules:
 *  - YAML front matter and HTML comments are stripped.
 *  - The first "# Heading" (H1) is the document title (falls back to the file name).
 *  - Every "## Heading" starts a new chunk. Text before the first "##" becomes an "Overview" chunk.
 *  - "###" and deeper stay inside their parent "##" chunk.
 *  - Chunks longer than MAX_CHARS are split on paragraph boundaries ("(part 2)", ...).
 *  - Files whose name starts with "_" are ignored (drafts / private notes).
 *
 * Usage: npm run build:kb
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface KbChunk {
  id: string;
  title: string;
  source_file: string;
  text: string;
}

const MAX_CHARS = 2400;
const MAX_CHUNKS_WARN = 100;

export function slugify(s: string): string {
  const slug = s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9一-鿿]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "section";
}

function splitLong(text: string): string[] {
  if (text.length <= MAX_CHARS) return [text];
  const parts: string[] = [];
  let current = "";
  for (const para of text.split(/\n{2,}/)) {
    if (current && current.length + para.length + 2 > MAX_CHARS) {
      parts.push(current.trim());
      current = "";
    }
    current += (current ? "\n\n" : "") + para;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

export function chunkMarkdown(markdown: string, sourceFile: string): KbChunk[] {
  let md = markdown.replace(/\r\n/g, "\n");
  md = md.replace(/^---\n[\s\S]*?\n---\n/, ""); // front matter
  md = md.replace(/<!--[\s\S]*?-->/g, ""); // HTML comments

  const fileSlug = slugify(basename(sourceFile, ".md"));
  let docTitle = basename(sourceFile, ".md");
  const h1 = md.match(/^#\s+(.+)$/m);
  if (h1?.[1]) {
    docTitle = h1[1].trim();
    md = md.replace(h1[0], "");
  }

  const sections: { heading: string; body: string }[] = [];
  let heading = "Overview";
  let buf: string[] = [];
  let inFence = false;
  for (const line of md.split("\n")) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    const m = !inFence ? line.match(/^##\s+(.+?)\s*#*\s*$/) : null;
    if (m?.[1]) {
      sections.push({ heading, body: buf.join("\n") });
      heading = m[1].trim();
      buf = [];
    } else {
      buf.push(line);
    }
  }
  sections.push({ heading, body: buf.join("\n") });

  const chunks: KbChunk[] = [];
  const seen = new Map<string, number>();
  for (const { heading: h, body } of sections) {
    const text = body.replace(/\n{3,}/g, "\n\n").trim();
    if (!text) continue;
    const parts = splitLong(text);
    parts.forEach((part, i) => {
      let id = `${fileSlug}#${slugify(h).slice(0, 60).replace(/-+$/, "")}${parts.length > 1 ? `-${i + 1}` : ""}`;
      const n = seen.get(id) ?? 0;
      seen.set(id, n + 1);
      if (n > 0) id = `${id}-${n + 1}`;
      const title = `${docTitle} › ${h}${parts.length > 1 ? ` (part ${i + 1})` : ""}`;
      chunks.push({ id, title, source_file: `kb/${basename(sourceFile)}`, text: part });
    });
  }
  return chunks;
}

function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const kbDir = join(root, "kb");
  const files = readdirSync(kbDir)
    .filter((f) => f.endsWith(".md") && !f.startsWith("_"))
    .sort();
  if (files.length === 0) throw new Error(`No markdown files in ${kbDir}`);

  const chunks = files.flatMap((f) => chunkMarkdown(readFileSync(join(kbDir, f), "utf8"), f));
  const hash = createHash("sha256").update(JSON.stringify(chunks)).digest("hex").slice(0, 12);
  const out = { version: hash, chunk_count: chunks.length, chunks };
  writeFileSync(join(root, "src", "kb.generated.json"), JSON.stringify(out, null, 2) + "\n");

  const placeholders = files.filter((f) => /placeholder/i.test(f));
  console.log(`build:kb  ${files.length} files -> ${chunks.length} chunks (version ${hash})`);
  for (const c of chunks) console.log(`  ${c.id.padEnd(48)} ${c.text.length} chars`);
  if (placeholders.length) {
    console.warn(`\n  WARNING: placeholder KB files still present: ${placeholders.join(", ")}`);
  }
  if (chunks.length > MAX_CHUNKS_WARN) {
    console.warn(
      `\n  WARNING: ${chunks.length} chunks. Rerank-all-chunks is designed for <${MAX_CHUNKS_WARN}; consider an embedding prefilter.`,
    );
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
