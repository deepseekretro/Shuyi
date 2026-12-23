#!/usr/bin/env node
/**
 * Orchestration helper for translating a Shuyi book through MCP.
 *
 * It automates the mechanical parts of the workflow so an agent/model only has
 * to produce the Chinese text:
 *   job         concise job/progress summary
 *   plan        pending chapters + suggested parallel ranges (with block counts)
 *   save        save one chapter with retries
 *   batch-save  save every NNNN.md in a directory (skips done chapters, retries)
 *   rebuild     rebuild translated.pdf from saved PDF block translations
 *   verify      end-to-end verification (pending, titles, blocks, images, PDF)
 *   images      pending illustration summary
 *
 * Usage:
 *   node scripts/translate-book.mjs job <bookId>
 *   node scripts/translate-book.mjs plan <bookId> [--parts N] [--prompt]
 *   node scripts/translate-book.mjs save <bookId> <chapter> <title> <file> [--retries N]
 *   node scripts/translate-book.mjs batch-save <bookId> <dir> [--titles file.json] [--retries N] [--concurrency N]
 *   node scripts/translate-book.mjs rebuild <bookId>
 *   node scripts/translate-book.mjs verify <bookId>
 *   node scripts/translate-book.mjs images <bookId>
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BASE_URL = (process.env.LIBREGET_API_BASE || "http://127.0.0.1:4321").replace(/\/+$/, "");
const MCP_URL = `${BASE_URL}/api/mcp`;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const TRANSLATIONS_DIR =
  process.env.LIBREGET_TRANSLATIONS_DIR || path.resolve(SCRIPT_DIR, "..", "translations");

/* ----------------------------- MCP client ----------------------------- */

async function callToolRaw(name, args, timeoutMs = 180000) {
  const response = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`MCP HTTP ${response.status}: ${await response.text()}`);
  }
  const payload = await response.json();
  if (payload.error) {
    throw new Error(`MCP error ${payload.error.code}: ${payload.error.message}`);
  }
  const result = payload.result;
  const text = (result?.content ?? [])
    .filter((item) => item?.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n");
  if (result?.isError) throw new Error(text || "MCP tool returned an error");
  return text;
}

async function callTool(name, args, timeoutMs) {
  return callToolRaw(name, args, timeoutMs);
}

function parseJsonText(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function getJob(bookId) {
  const text = await callTool("get_translation_job", { bookId });
  const data = parseJsonText(text);
  if (!data) throw new Error(`Unexpected get_translation_job response: ${text.slice(0, 300)}`);
  return data;
}

async function readVfs(pathName, maxChars = 200000) {
  const text = await callTool("read_virtual_file", { path: pathName, max_chars: maxChars });
  const data = parseJsonText(text);
  if (!data || typeof data.content !== "string") {
    throw new Error(`Unexpected read_virtual_file response for ${pathName}`);
  }
  return data;
}

/* ----------------------------- helpers ----------------------------- */

function hasChinese(value) {
  return /[\u3400-\u9fff]/.test(String(value || ""));
}

function joinTranslatedLines(lines) {
  let out = "";
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (!out) {
      out = line;
      continue;
    }
    if (/[\u3400-\u9fff]$/.test(out) && /^[\u3400-\u9fff]/.test(line)) {
      out += line;
    } else {
      out += ` ${line}`;
    }
  }
  return out;
}

function parseBlocks(markdown) {
  const blocks = [];
  let paragraph = [];
  const flush = () => {
    const text = joinTranslatedLines(paragraph);
    if (text) blocks.push(text);
    paragraph = [];
  };
  for (const raw of String(markdown || "").replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line) {
      flush();
      continue;
    }
    if (/^!\[[^\]]*\]\([^)]+\)\s*$/.test(line)) {
      flush();
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      flush();
      blocks.push(heading[2].trim());
      continue;
    }
    if (/^>\s*\[图片占位\]/.test(line)) {
      flush();
      continue;
    }
    paragraph.push(line);
  }
  flush();
  return blocks;
}

function imageRefs(markdown) {
  const refs = [];
  for (const match of String(markdown || "").matchAll(/!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    refs.push(match[1]);
  }
  return refs;
}

function imageKey(ref) {
  return String(ref).split(/[?#]/)[0].split("/").pop() || String(ref);
}

function firstHeading(markdown) {
  const match = /^#\s+(.+)$/m.exec(String(markdown || ""));
  return match ? match[1].trim() : "";
}

function parseOptions(argv) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        options[key] = next;
        i += 1;
      } else {
        options[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, options };
}

async function readLocalBookFile(bookId, relativePath) {
  try {
    return await fs.readFile(path.join(TRANSLATIONS_DIR, bookId, relativePath), "utf8");
  } catch {
    return null;
  }
}

async function readChapterText(bookId, chapter) {
  const local = await readLocalBookFile(bookId, `chapters/${chapter.id}.md`);
  if (local !== null) return { content: local, truncated: false, source: "local" };
  const data = await readVfs(`/library/${bookId}/chapters/${chapter.id}.md`, 200000);
  return { content: data.content, truncated: Boolean(data.truncated), source: "mcp" };
}

async function readSourceText(bookId, chapter) {
  const sourceFile = chapter.sourceFile || `source/${chapter.id}.md`;
  const local = await readLocalBookFile(bookId, sourceFile);
  if (local !== null) return { content: local, truncated: false, source: "local" };
  const data = await readVfs(`/library/${bookId}/source/${chapter.id}.md`, 200000);
  return { content: data.content, truncated: Boolean(data.truncated), source: "mcp" };
}

async function readLayout(bookId) {
  const local = await readLocalBookFile(bookId, "layout.json");
  if (local !== null) {
    try {
      return JSON.parse(local);
    } catch {
      return null;
    }
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function saveWithRetry(bookId, chapter, title, content, retries = 3) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      const text = await callTool("save_translation_chapter", {
        bookId,
        chapter,
        title,
        content,
      });
      const data = parseJsonText(text);
      if (!data || data.ok === false) {
        throw new Error(data?.error || text.slice(0, 300));
      }
      return data;
    } catch (error) {
      lastError = error;
      if (attempt < retries) {
        await sleep(1000 * 2 ** (attempt - 1));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function splitParts(chapters, partsCount) {
  const total = chapters.reduce((sum, item) => sum + item.chars, 0);
  const target = total / Math.max(1, partsCount);
  const parts = [];
  let current = [];
  let currentChars = 0;
  for (let i = 0; i < chapters.length; i += 1) {
    const remainingChapters = chapters.length - i;
    const remainingParts = partsCount - parts.length;
    if (
      current.length > 0 &&
      currentChars >= target &&
      remainingParts > 1 &&
      remainingChapters >= remainingParts
    ) {
      parts.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(chapters[i]);
    currentChars += chapters[i].chars;
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

function summarizeJob(job) {
  const book = job.book ?? {};
  return {
    ok: true,
    bookId: book.id,
    title: book.title,
    titleZh: book.titleZh,
    titleZhTranslated: job.titleZhTranslated,
    author: book.author,
    authorZh: book.authorZh,
    authorZhTranslated: job.authorZhTranslated,
    sourceType: book.sourceType ?? "epub",
    status: book.status,
    progress: book.progress,
    translatedDocuments: book.translatedDocuments,
    totalDocuments: book.totalDocuments,
    message: book.message,
    pendingChapters: job.pendingChapters ?? [],
    pendingImages: job.pendingImages ?? [],
    imageCount: job.imageCount ?? 0,
    imagesTranslated: job.imagesTranslated ?? 0,
    imagesSkipped: job.imagesSkipped ?? 0,
    tocTranslationRequired: job.tocTranslationRequired,
    ...(book.sourceType === "pdf"
      ? {
          pdf: {
            layout: job.pdf?.layout ?? false,
            pageCount: job.pdf?.pageCount,
            translatedPdfFile: job.pdf?.translatedPdfFile,
            buildError: job.pdf?.buildError,
          },
        }
      : {}),
  };
}

/* ----------------------------- commands ----------------------------- */

async function cmdJob(bookId) {
  const job = await getJob(bookId);
  console.log(JSON.stringify(summarizeJob(job), null, 2));
}

async function cmdPlan(bookId, options) {
  const job = await getJob(bookId);
  const book = job.book ?? {};
  const pending = job.pendingChapters ?? [];
  const tocByIndex = new Map((job.toc ?? []).map((entry) => [entry.index, entry]));
  const items = [];
  for (const index of pending) {
    const entry = tocByIndex.get(index);
    if (!entry) continue;
    const source = await readSourceText(bookId, entry);
    const blocks = parseBlocks(source.content).length;
    const images = imageRefs(source.content).length;
    items.push({
      index: entry.index,
      id: entry.id,
      title: entry.title,
      sourceTitle: entry.sourceTitle,
      sourcePath: entry.sourcePath,
      chars: source.content.length,
      blocks,
      images,
      ...(source.truncated ? { truncated: true } : {}),
    });
  }
  const totalChars = items.reduce((sum, item) => sum + item.chars, 0);
  const requestedParts = Number(options.parts);
  const partsCount = Number.isFinite(requestedParts) && requestedParts > 0
    ? Math.min(items.length || 1, Math.floor(requestedParts))
    : Math.min(items.length || 1, Math.max(1, Math.ceil(totalChars / 60000)));
  const parts = splitParts(items, partsCount).map((list, i) => ({
    part: i + 1,
    from: list[0].index,
    to: list[list.length - 1].index,
    chapters: list.length,
    chars: list.reduce((sum, item) => sum + item.chars, 0),
    items: list,
  }));
  const output = {
    ok: true,
    bookId,
    title: book.title,
    titleZh: book.titleZh,
    authorZh: book.authorZh,
    sourceType: book.sourceType ?? "epub",
    status: book.status,
    progress: book.progress,
    translatedDocuments: book.translatedDocuments,
    totalDocuments: book.totalDocuments,
    pendingChapters: pending,
    pendingImages: job.pendingImages ?? [],
    tocTranslationRequired: job.tocTranslationRequired,
    ...(book.sourceType === "pdf"
      ? {
          pdf: {
            layout: job.pdf?.layout ?? false,
            pageCount: job.pdf?.pageCount,
            translatedPdfFile: job.pdf?.translatedPdfFile,
            buildError: job.pdf?.buildError,
          },
        }
      : {}),
    parts,
    ...(options.prompt ? { prompt: job.prompt, instructions: job.instructions } : {}),
  };
  console.log(JSON.stringify(output, null, 2));
}

async function cmdSave(bookId, chapter, title, file, options) {
  const content = await fs.readFile(file, "utf8");
  if (!content.trim()) throw new Error(`Content is empty: ${file}`);
  const retries = Number(options.retries) > 0 ? Math.floor(Number(options.retries)) : 3;
  const data = await saveWithRetry(bookId, chapter, title, content, retries);
  const book = data.book ?? {};
  console.log(
    JSON.stringify(
      {
        ok: true,
        savedChapter: {
          index: data.chapter?.index,
          id: data.chapter?.id,
          title: data.chapter?.title,
          charCount: data.chapter?.charCount,
        },
        progress: {
          status: book.status,
          progress: book.progress,
          translatedDocuments: book.translatedDocuments,
          totalDocuments: book.totalDocuments,
          message: book.message,
        },
        ...(book.sourceType === "pdf"
          ? {
              pdf: {
                translatedPdfFile: book.translatedPdfFile,
                pdfBuildError: book.pdfBuildError,
              },
            }
          : {}),
        nextBatch: data.nextBatch ?? [],
      },
      null,
      2,
    ),
  );
}

function normalizeTitles(raw) {
  const map = new Map();
  const add = (chapter, title) => {
    if (chapter === undefined || chapter === null || !title) return;
    const numeric = Number(chapter);
    if (Number.isFinite(numeric)) map.set(String(numeric), String(title).trim());
    map.set(String(chapter).trim(), String(title).trim());
  };
  if (Array.isArray(raw)) {
    for (const entry of raw) add(entry?.chapter, entry?.title);
  } else if (raw && typeof raw === "object") {
    if (Array.isArray(raw.titles)) {
      for (const entry of raw.titles) add(entry?.chapter, entry?.title);
    } else {
      for (const [chapter, title] of Object.entries(raw)) {
        if (typeof title === "string") add(chapter, title);
      }
    }
  }
  return map;
}

async function cmdBatchSave(bookId, dir, options) {
  const job = await getJob(bookId);
  const toc = job.toc ?? [];
  const tocByIndex = new Map(toc.map((entry) => [entry.index, entry]));
  const done = new Set(toc.filter((entry) => entry.status === "done").map((entry) => entry.index));
  let titlesMap = new Map();
  if (typeof options.titles === "string") {
    const raw = JSON.parse(await fs.readFile(options.titles, "utf8"));
    titlesMap = normalizeTitles(raw);
  }
  const retries = Number(options.retries) > 0 ? Math.floor(Number(options.retries)) : 3;
  const concurrency = Number(options.concurrency) > 0 ? Math.floor(Number(options.concurrency)) : 2;
  const isPdf = job.book?.sourceType === "pdf";
  const layout = isPdf ? await readLayout(bookId) : null;
  const allowBlockMismatch = options["allow-block-mismatch"] === true;

  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && /^\d{1,4}\.md$/.test(entry.name))
    .map((entry) => ({
      index: Number.parseInt(entry.name, 10),
      file: path.join(dir, entry.name),
    }))
    .filter((item) => Number.isFinite(item.index))
    .sort((a, b) => a.index - b.index);

  const saved = [];
  const skipped = [];
  const failed = [];
  const queue = [];
  for (const item of files) {
    if (done.has(item.index)) {
      skipped.push(item.index);
      continue;
    }
    queue.push(item);
  }

  let cursor = 0;
  async function worker() {
    while (cursor < queue.length) {
      const item = queue[cursor];
      cursor += 1;
      const entry = tocByIndex.get(item.index);
      if (!entry) {
        failed.push({ chapter: item.index, error: "chapter not found in job.toc" });
        continue;
      }
      try {
        const content = await fs.readFile(item.file, "utf8");
        if (!content.trim()) throw new Error("translation file is empty");
        if (isPdf && layout && !allowBlockMismatch) {
          const expected = layout.chapters?.[entry.id]?.length ?? 0;
          const actual = parseBlocks(content).length;
          if (expected > 0 && actual !== expected) {
            throw new Error(
              `PDF block count mismatch: got ${actual}, expected ${expected} (pass --allow-block-mismatch to override)`,
            );
          }
        }
        const padded = String(item.index).padStart(4, "0");
        const title =
          titlesMap.get(String(item.index)) ||
          titlesMap.get(padded) ||
          (hasChinese(entry.title) ? entry.title : "") ||
          firstHeading(content) ||
          entry.sourceTitle ||
          entry.title;
        if (!title) throw new Error("no chapter title available");
        await saveWithRetry(bookId, item.index, title, content, retries);
        saved.push({ chapter: item.index, title });
      } catch (error) {
        failed.push({
          chapter: item.index,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length || 1) }, () => worker()));

  const after = await getJob(bookId);
  const book = after.book ?? {};
  console.log(
    JSON.stringify(
      {
        ok: failed.length === 0,
        bookId,
        savedCount: saved.length,
        skippedCount: skipped.length,
        failedCount: failed.length,
        saved,
        skipped,
        failed,
        progress: {
          status: book.status,
          progress: book.progress,
          translatedDocuments: book.translatedDocuments,
          totalDocuments: book.totalDocuments,
          pendingChapters: after.pendingChapters ?? [],
        },
      },
      null,
      2,
    ),
  );
  if (failed.length > 0) process.exitCode = 1;
}

async function cmdRebuild(bookId) {
  const text = await callTool("rebuild_translated_pdf", { bookId }, 300000);
  const data = parseJsonText(text);
  if (!data) {
    console.log(text);
    return;
  }
  console.log(
    JSON.stringify(
      {
        ok: data.ok !== false && !data.pdfBuildError,
        bookId: data.bookId ?? bookId,
        translatedPdfFile: data.translatedPdfFile,
        pdfBuildError: data.pdfBuildError,
        translatedPdfPath: data.translatedPdfPath,
        ...(data.warnings?.length ? { warnings: data.warnings } : {}),
      },
      null,
      2,
    ),
  );
  if (data.pdfBuildError) process.exitCode = 1;
}

async function cmdVerify(bookId) {
  const job = await getJob(bookId);
  const book = job.book ?? {};
  const issues = [];
  const warnings = [];
  const pendingChapters = job.pendingChapters ?? [];
  const pendingImages = job.pendingImages ?? [];
  const toc = job.toc ?? [];
  const nonChineseTitles = [];
  const blockMismatches = [];
  const missingImagePlaceholders = [];
  const imageOrderMismatches = [];

  if (book.status !== "done") {
    issues.push(`book.status is ${book.status ?? "unknown"} (expected done)`);
  }
  if (pendingChapters.length > 0) {
    issues.push(`pendingChapters: ${pendingChapters.length} (${pendingChapters.slice(0, 10).join(", ")}${pendingChapters.length > 10 ? ", …" : ""})`);
  }
  if (job.tocTranslationRequired) {
    issues.push("tocTranslationRequired is true");
  }
  if (!job.titleZhTranslated) {
    issues.push("titleZh is not translated to Chinese");
  }
  if (!job.authorZhTranslated) {
    issues.push("authorZh is not translated to Chinese");
  }
  if (pendingImages.length > 0) {
    issues.push(`pendingImages: ${pendingImages.length} (${pendingImages.slice(0, 10).join(", ")}${pendingImages.length > 10 ? ", …" : ""})`);
  }

  const isPdf = book.sourceType === "pdf";
  const layout = isPdf ? await readLayout(bookId) : null;
  if (isPdf && !layout) {
    warnings.push("layout.json not found locally; skipped PDF block-count verification");
  }

  let checkedChapters = 0;
  for (const entry of toc) {
    if (!hasChinese(entry.title)) {
      nonChineseTitles.push({ chapter: entry.index, title: entry.title });
    }
    if (entry.status !== "done") continue;
    checkedChapters += 1;
    const chapter = await readChapterText(bookId, entry);
    if (chapter.truncated) {
      warnings.push(`chapter ${entry.index} content truncated while reading via MCP`);
    }
    if (isPdf && layout) {
      const expected = layout.chapters?.[entry.id]?.length ?? 0;
      const actual = parseBlocks(chapter.content).length;
      if (actual !== expected) {
        blockMismatches.push({ chapter: entry.index, blocks: actual, expected });
      }
    }
    const source = await readSourceText(bookId, entry);
    if (source.truncated) {
      warnings.push(`source ${entry.index} truncated while reading via MCP; image placeholder check may be partial`);
    }
    const sourceRefs = imageRefs(source.content);
    if (sourceRefs.length > 0) {
      const chapterRefs = imageRefs(chapter.content);
      const chapterKeys = new Set(chapterRefs.map(imageKey));
      const missing = sourceRefs.filter((ref) => !chapterKeys.has(imageKey(ref)));
      if (missing.length > 0) {
        missingImagePlaceholders.push({ chapter: entry.index, missing });
      }
      const sourceKeys = sourceRefs.map(imageKey);
      const chapterOrder = chapterRefs.map(imageKey).filter((key) => sourceKeys.includes(key));
      const expectedOrder = sourceKeys.filter((key) => chapterKeys.has(key));
      if (
        missing.length === 0 &&
        chapterOrder.length === expectedOrder.length &&
        chapterOrder.some((key, i) => key !== expectedOrder[i])
      ) {
        imageOrderMismatches.push({ chapter: entry.index });
      }
    }
  }

  if (nonChineseTitles.length > 0) {
    issues.push(`nonChineseTitles: ${nonChineseTitles.map((item) => `${item.chapter}:${item.title}`).join(", ")}`);
  }
  if (blockMismatches.length > 0) {
    issues.push(`PDF block mismatches: ${blockMismatches.length} chapter(s)`);
  }
  if (missingImagePlaceholders.length > 0) {
    issues.push(`missing image placeholders: ${missingImagePlaceholders.length} chapter(s)`);
  }
  if (imageOrderMismatches.length > 0) {
    warnings.push(`image placeholder order differs in ${imageOrderMismatches.length} chapter(s)`);
  }

  if (isPdf) {
    if (!job.pdf?.translatedPdfFile) {
      issues.push("translatedPdfFile is missing");
    }
    if (job.pdf?.buildError) {
      issues.push(`pdfBuildError: ${job.pdf.buildError}`);
    }
    const localPdf = path.join(TRANSLATIONS_DIR, bookId, "translated.pdf");
    try {
      const stat = await fs.stat(localPdf);
      if (stat.size === 0) issues.push("translated.pdf is empty");
    } catch {
      warnings.push("translated.pdf not found locally (may be running against a remote server)");
    }
  }

  const localReadme = await readLocalBookFile(bookId, "README.md");
  const localToc = await readLocalBookFile(bookId, "toc.md");
  if (localReadme === null || localToc === null) {
    warnings.push("README.md or toc.md not found locally");
  }

  const output = {
    ok: issues.length === 0,
    bookId,
    titleZh: book.titleZh,
    authorZh: book.authorZh,
    sourceType: book.sourceType ?? "epub",
    status: book.status,
    progress: book.progress,
    translatedDocuments: book.translatedDocuments,
    totalDocuments: book.totalDocuments,
    pendingChapters,
    pendingImages,
    tocTranslationRequired: job.tocTranslationRequired,
    ...(isPdf
      ? {
          translatedPdfFile: job.pdf?.translatedPdfFile,
          pdfBuildError: job.pdf?.buildError,
          pageCount: job.pdf?.pageCount,
        }
      : {}),
    checkedChapters,
    nonChineseTitles,
    blockMismatches,
    missingImagePlaceholders,
    imageOrderMismatches,
    issues,
    warnings,
  };
  console.log(JSON.stringify(output, null, 2));
  if (!output.ok) process.exitCode = 1;
}

async function cmdImages(bookId) {
  const job = await getJob(bookId);
  console.log(
    JSON.stringify(
      {
        ok: true,
        bookId,
        imageCount: job.imageCount ?? 0,
        imagesTranslated: job.imagesTranslated ?? 0,
        imagesSkipped: job.imagesSkipped ?? 0,
        pendingImages: job.pendingImages ?? [],
      },
      null,
      2,
    ),
  );
}

/* ----------------------------- main ----------------------------- */

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command) {
    console.error(
      "Usage: node scripts/translate-book.mjs <job|plan|save|batch-save|rebuild|verify|images> [args...]",
    );
    process.exit(2);
  }
  const { positional, options } = parseOptions(rest);
  const [bookId, ...args] = positional;

  if (command === "job") {
    if (!bookId) throw new Error("Usage: job <bookId>");
    await cmdJob(bookId);
    return;
  }
  if (command === "plan") {
    if (!bookId) throw new Error("Usage: plan <bookId> [--parts N] [--prompt]");
    await cmdPlan(bookId, options);
    return;
  }
  if (command === "save") {
    const [chapter, title, file] = args;
    if (!bookId || !chapter || !title || !file) {
      throw new Error("Usage: save <bookId> <chapter> <title> <file> [--retries N]");
    }
    await cmdSave(bookId, chapter, title, file, options);
    return;
  }
  if (command === "batch-save") {
    const [dir] = args;
    if (!bookId || !dir) {
      throw new Error("Usage: batch-save <bookId> <dir> [--titles file.json] [--retries N] [--concurrency N]");
    }
    await cmdBatchSave(bookId, dir, options);
    return;
  }
  if (command === "rebuild") {
    if (!bookId) throw new Error("Usage: rebuild <bookId>");
    await cmdRebuild(bookId);
    return;
  }
  if (command === "verify") {
    if (!bookId) throw new Error("Usage: verify <bookId>");
    await cmdVerify(bookId);
    return;
  }
  if (command === "images") {
    if (!bookId) throw new Error("Usage: images <bookId>");
    await cmdImages(bookId);
    return;
  }
  throw new Error(`Unknown command: ${command}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
