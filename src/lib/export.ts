import fs from "node:fs/promises";
import path from "node:path";
import {
  getBook,
  TRANSLATIONS_DIR,
  validateBookId,
  type BookRecord,
  type ChapterRecord,
} from "@/lib/translations";
import { ZipWriter } from "@/lib/zip";
import {
  createTempArchiveDir,
  listRegularFilesInDir,
  normalizeRelativePath,
  readTextFileWithin,
  resolveRegularFileWithin,
  safeDownloadName,
  type PreparedArchive,
} from "@/lib/archive-files";

export type BookExportFormat = "md" | "json" | "zip";

export type BookExportErrorCode =
  | "INVALID_BOOK_ID"
  | "INVALID_FORMAT"
  | "BOOK_NOT_FOUND"
  | "BOOK_NOT_READY";

export class BookExportError extends Error {
  code: BookExportErrorCode;
  status: number;

  constructor(code: BookExportErrorCode, message: string) {
    super(message);
    this.name = "BookExportError";
    this.code = code;
    this.status =
      code === "BOOK_NOT_FOUND"
        ? 404
        : code === "BOOK_NOT_READY"
          ? 409
          : 400;
  }
}

export function normalizeExportFormat(input: unknown): BookExportFormat {
  const value = String(input ?? "").trim().toLowerCase();
  if (!value || value === "md" || value === "markdown") return "md";
  if (value === "json") return "json";
  if (value === "zip") return "zip";
  throw new BookExportError(
    "INVALID_FORMAT",
    `Unsupported export format: ${value}. Use md, json or zip.`,
  );
}

/** Validate the id and load the book, mapping failures to clear HTTP errors. */
export async function getExportableBook(bookIdInput: string): Promise<BookRecord> {
  let bookId: string;
  try {
    bookId = validateBookId(String(bookIdInput ?? "").trim());
  } catch {
    throw new BookExportError("INVALID_BOOK_ID", "Invalid book id");
  }
  const book = await getBook(bookId);
  if (!book) {
    throw new BookExportError("BOOK_NOT_FOUND", "Book not found");
  }
  const preprocessing =
    book.preprocess &&
    book.preprocess.stage !== "done" &&
    book.preprocess.stage !== "error";
  if (preprocessing) {
    throw new BookExportError(
      "BOOK_NOT_READY",
      `Book is still being preprocessed (${book.preprocess?.stage}); try again later`,
    );
  }
  if (!book.chapters || book.chapters.length === 0) {
    throw new BookExportError("BOOK_NOT_READY", "Book has no chapters to export yet");
  }
  return book;
}

export function formatExportAuthor(book: Pick<BookRecord, "author" | "authorZh">): string {
  const zh = (book.authorZh ?? "").trim();
  const original = (book.author ?? "").trim();
  if (zh && original && zh !== original) return `${zh}（${original}）`;
  if (zh) return zh;
  if (original) return original;
  return "未知";
}

export interface BookExportPdfSummary {
  layout: boolean;
  pageCount?: number;
  translatedPdfFile?: string;
  translatedPdfUpdatedAt?: string;
  buildError?: string;
}

export interface BookExportMetadata {
  id: string;
  uploadId: string;
  sourceName: string;
  title: string;
  titleZh: string;
  author?: string;
  authorZh?: string;
  authorDisplay: string;
  sourceLang?: string;
  targetLang: string;
  status: BookRecord["status"];
  progress: number;
  totalDocuments: number;
  translatedDocuments: number;
  chapterCount: number;
  translationMode?: BookRecord["translationMode"];
  sourceType?: BookRecord["sourceType"];
  createdAt: string;
  updatedAt: string;
  pdf?: BookExportPdfSummary;
}

/** Book metadata without transient/internal fields (preprocess, batches, cover paths…). */
export function cleanBookMetadata(book: BookRecord): BookExportMetadata {
  const metadata: BookExportMetadata = {
    id: book.id,
    uploadId: book.uploadId,
    sourceName: book.sourceName,
    title: book.title,
    titleZh: book.titleZh,
    ...(book.author ? { author: book.author } : {}),
    ...(book.authorZh ? { authorZh: book.authorZh } : {}),
    authorDisplay: formatExportAuthor(book),
    ...(book.sourceLang ? { sourceLang: book.sourceLang } : {}),
    targetLang: book.targetLang,
    status: book.status,
    progress: book.progress,
    totalDocuments: book.totalDocuments,
    translatedDocuments: book.translatedDocuments,
    chapterCount: book.chapters?.length ?? 0,
    ...(book.translationMode ? { translationMode: book.translationMode } : {}),
    ...(book.sourceType ? { sourceType: book.sourceType } : {}),
    createdAt: book.createdAt,
    updatedAt: book.updatedAt,
  };
  if (book.sourceType === "pdf" || book.pdfLayout || book.translatedPdfFile) {
    metadata.pdf = {
      layout: Boolean(book.pdfLayout),
      ...(book.pdfPageCount !== undefined ? { pageCount: book.pdfPageCount } : {}),
      ...(book.translatedPdfFile ? { translatedPdfFile: book.translatedPdfFile } : {}),
      ...(book.translatedPdfUpdatedAt
        ? { translatedPdfUpdatedAt: book.translatedPdfUpdatedAt }
        : {}),
      ...(book.pdfBuildError ? { buildError: book.pdfBuildError } : {}),
    };
  }
  return metadata;
}

export interface BookExportChapter {
  index: number;
  id: string;
  title: string;
  sourceTitle?: string;
  status: "done" | "pending";
  translated: boolean;
  charCount: number;
  /** Normalized Markdown content, only when the translated chapter file exists. */
  content: string | null;
  /** Reading-order file relative to the book directory (internal, not serialized). */
  filePath: string | null;
  /** Original source chapter file relative to the book directory. */
  sourcePath: string | null;
}

export interface BookExportData {
  book: BookRecord;
  metadata: BookExportMetadata;
  chapters: BookExportChapter[];
  glossary?: unknown;
  readingProgress?: Record<string, unknown>;
}

function chapterRelativePath(
  chapter: ChapterRecord,
  kind: "chapters" | "source",
): string | null {
  const raw =
    kind === "chapters"
      ? chapter.file || `chapters/${chapter.id}.md`
      : chapter.sourceFile || `source/${chapter.id}.md`;
  const normalized = normalizeRelativePath(raw);
  if (normalized && normalized.startsWith(`${kind}/`)) return normalized;
  if (/^[a-zA-Z0-9_-]+$/.test(chapter.id)) return `${kind}/${chapter.id}.md`;
  return null;
}

async function readJsonFileWithin(
  bookDir: string,
  relativePath: string,
): Promise<{ raw: string; parsed?: unknown } | null> {
  const raw = await readTextFileWithin(bookDir, relativePath);
  if (raw === null) return null;
  try {
    return { raw, parsed: JSON.parse(raw) };
  } catch {
    return { raw };
  }
}

/** Load a consistent snapshot of everything needed for md/json/zip exports. */
export async function loadBookExportData(bookIdInput: string): Promise<BookExportData> {
  const book = await getExportableBook(bookIdInput);
  const bookDir = path.join(TRANSLATIONS_DIR, book.id);
  const sortedChapters = [...(book.chapters ?? [])].sort(
    (a, b) => a.index - b.index || a.id.localeCompare(b.id),
  );

  const chapters: BookExportChapter[] = [];
  for (const chapter of sortedChapters) {
    const filePath = chapterRelativePath(chapter, "chapters");
    const raw = filePath ? await readTextFileWithin(bookDir, filePath) : null;
    const content = raw
      ? raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/\s+$/, "")
      : null;
    const translated = Boolean(content && content.trim());
    chapters.push({
      index: chapter.index,
      id: chapter.id,
      title: chapter.title,
      ...(chapter.sourceTitle ? { sourceTitle: chapter.sourceTitle } : {}),
      status: translated ? "done" : (chapter.status ?? "pending"),
      translated,
      charCount: chapter.charCount ?? 0,
      content: translated ? content : null,
      filePath,
      sourcePath: chapterRelativePath(chapter, "source"),
    });
  }

  const glossaryFile = await readJsonFileWithin(bookDir, "glossary.json");
  const progressFile = await readJsonFileWithin(bookDir, "reading-progress.json");

  return {
    book,
    metadata: cleanBookMetadata(book),
    chapters,
    ...(glossaryFile
      ? { glossary: glossaryFile.parsed !== undefined ? glossaryFile.parsed : glossaryFile.raw }
      : {}),
    ...(progressFile?.parsed && typeof progressFile.parsed === "object"
      ? { readingProgress: progressFile.parsed as Record<string, unknown> }
      : {}),
  };
}

function stripLeadingChapterHeading(content: string, title: string): string {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  let first = 0;
  while (first < lines.length && !lines[first].trim()) first += 1;
  if (first < lines.length) {
    const match = /^#\s+(.+?)\s*#*\s*$/.exec(lines[first].trim());
    if (match) {
      const heading = match[1].trim();
      const normalizedTitle = (title ?? "").trim();
      if (!normalizedTitle || heading === normalizedTitle) {
        lines.splice(0, first + 1);
        while (lines.length > 0 && !lines[0].trim()) lines.shift();
      }
    }
  }
  return lines.join("\n").replace(/\s+$/, "");
}

/** Render the merged, reading-order Markdown export (TOC + chapter separators). */
export function renderBookMarkdown(data: BookExportData): string {
  const { book, metadata, chapters } = data;
  const title = (book.titleZh || book.title || `book-${book.id}`).trim();
  const parts: string[] = [];
  parts.push(`# ${title}`);
  parts.push(
    [
      `- 原书名：${book.title}`,
      `- 原作者：${formatExportAuthor(book)}`,
      `- 原文语言：${book.sourceLang || "未知"}`,
      `- 翻译语言：简体中文`,
      `- 章节数：${chapters.length}`,
    ].join("\n"),
  );
  if (chapters.length > 0) {
    parts.push(
      [
        "## 目录",
        "",
        ...chapters.map(
          (chapter) =>
            `${chapter.index}. ${chapter.title}${chapter.translated ? "" : "（未翻译）"}`,
        ),
      ].join("\n"),
    );
  }
  for (const chapter of chapters) {
    parts.push("---");
    parts.push(`## ${chapter.index}. ${chapter.title}`);
    if (chapter.content) {
      parts.push(stripLeadingChapterHeading(chapter.content, chapter.title));
    } else {
      parts.push("> （本章尚未翻译或译文文件缺失）");
    }
  }
  return `${parts.join("\n\n").replace(/\s+$/, "")}\n`;
}

export interface BookExportJson {
  format: "shuyi-book-export";
  version: 1;
  exportedAt: string;
  book: BookExportMetadata;
  chapters: Array<{
    index: number;
    id: string;
    title: string;
    sourceTitle?: string;
    status: "done" | "pending";
    translated: boolean;
    charCount: number;
    content?: string;
  }>;
  glossary?: unknown;
  readingProgress?: Record<string, unknown>;
}

/** Structured JSON export: metadata + translated chapter contents + extras. */
export function buildBookExportJson(data: BookExportData, now = new Date()): BookExportJson {
  return {
    format: "shuyi-book-export",
    version: 1,
    exportedAt: now.toISOString(),
    book: data.metadata,
    chapters: data.chapters.map((chapter) => ({
      index: chapter.index,
      id: chapter.id,
      title: chapter.title,
      ...(chapter.sourceTitle ? { sourceTitle: chapter.sourceTitle } : {}),
      status: chapter.status,
      translated: chapter.translated,
      charCount: chapter.charCount,
      ...(chapter.content ? { content: chapter.content } : {}),
    })),
    ...(data.glossary !== undefined ? { glossary: data.glossary } : {}),
    ...(data.readingProgress !== undefined ? { readingProgress: data.readingProgress } : {}),
  };
}

function renderBundleReadme(data: BookExportData): string {
  const { book, chapters } = data;
  const title = (book.titleZh || book.title || `book-${book.id}`).trim();
  return (
    [
      `# ${title}`,
      "",
      `- 原书名：${book.title}`,
      `- 原作者：${formatExportAuthor(book)}`,
      `- 原文语言：${book.sourceLang || "未知"}`,
      `- 翻译语言：简体中文`,
      `- 章节数：${chapters.length}`,
      ...(book.translatedPdfFile ? [`- 版式译文 PDF：translated.pdf`] : []),
      "",
      "入口文件：`toc.md` 或 `chapters/` 目录。",
    ].join("\n") + "\n"
  );
}

function renderBundleToc(data: BookExportData): string {
  const { book, chapters } = data;
  const title = (book.titleZh || book.title || `book-${book.id}`).trim();
  const lines = chapters.map(
    (chapter) =>
      `${chapter.index}. [${chapter.title}](chapters/${chapter.id}.md)${chapter.translated ? "" : "（未翻译）"}`,
  );
  return `# ${title}\n\n## 目录\n\n${lines.join("\n")}\n`;
}

export async function exportBookMarkdown(bookIdInput: string): Promise<string> {
  const data = await loadBookExportData(bookIdInput);
  return renderBookMarkdown(data);
}

export async function exportBookJson(bookIdInput: string): Promise<BookExportJson> {
  const data = await loadBookExportData(bookIdInput);
  return buildBookExportJson(data);
}

/**
 * Build a portable ZIP bundle in a temp file and return its path + cleanup
 * callback. Large files (images, translated.pdf) are streamed straight from
 * disk by ZipWriter, never buffered in memory.
 */
export async function exportBookZip(bookIdInput: string): Promise<PreparedArchive> {
  const data = await loadBookExportData(bookIdInput);
  const book = data.book;
  const bookDir = path.join(TRANSLATIONS_DIR, book.id);
  const fileName = `${safeDownloadName(book.titleZh || book.title, `book-${book.id}`)}.zip`;
  const temp = await createTempArchiveDir(`shuyi-export-${book.id}`, `book-${book.id}.zip`);
  const writer = await ZipWriter.create(temp.filePath);
  try {
    const added = new Set<string>();
    const addFileOnce = async (entryName: string, absolutePath: string): Promise<boolean> => {
      if (added.has(entryName)) return false;
      const ok = await writer.addFile(entryName, absolutePath, { ignoreErrors: true });
      if (ok) added.add(entryName);
      return ok;
    };
    const addBufferOnce = async (entryName: string, content: string | Buffer): Promise<void> => {
      if (added.has(entryName)) return;
      await writer.addBuffer(
        entryName,
        Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8"),
      );
      added.add(entryName);
    };

    const readme = await resolveRegularFileWithin(bookDir, "README.md");
    if (!readme || !(await addFileOnce("README.md", readme.absolute))) {
      await addBufferOnce("README.md", renderBundleReadme(data));
    }
    const toc = await resolveRegularFileWithin(bookDir, "toc.md");
    if (!toc || !(await addFileOnce("toc.md", toc.absolute))) {
      await addBufferOnce("toc.md", renderBundleToc(data));
    }

    await addBufferOnce(
      "book.json",
      `${JSON.stringify(buildBookExportJson(data), null, 2)}\n`,
    );

    for (const optional of ["glossary.json", "reading-progress.json"]) {
      const file = await resolveRegularFileWithin(bookDir, optional);
      if (file) await addFileOnce(optional, file.absolute);
    }

    // Chapters: prefer the file on disk; fall back to the snapshot if a write
    // replaced/removed it between reading and archiving.
    for (const chapter of data.chapters) {
      if (!chapter.filePath) continue;
      const resolved = await resolveRegularFileWithin(bookDir, chapter.filePath);
      const entryName = `chapters/${path.posix.basename(chapter.filePath)}`;
      if (resolved && (await addFileOnce(entryName, resolved.absolute))) continue;
      if (chapter.content) {
        await addBufferOnce(entryName, `${chapter.content}\n`);
      }
    }

    for (const chapter of data.chapters) {
      if (!chapter.sourcePath) continue;
      const resolved = await resolveRegularFileWithin(bookDir, chapter.sourcePath);
      if (!resolved) continue;
      await addFileOnce(`source/${path.posix.basename(chapter.sourcePath)}`, resolved.absolute);
    }

    const imageFiles = await listRegularFilesInDir(path.join(bookDir, "images"));
    for (const file of imageFiles) {
      await addFileOnce(`images/${file.relative}`, file.absolute);
    }
    const originalImageFiles = await listRegularFilesInDir(
      path.join(bookDir, "images", "original"),
    );
    for (const file of originalImageFiles) {
      await addFileOnce(`images/original/${file.relative}`, file.absolute);
    }

    const pdfCandidate = book.translatedPdfFile || "translated.pdf";
    const pdfFile = await resolveRegularFileWithin(bookDir, pdfCandidate);
    if (pdfFile) {
      await addFileOnce("translated.pdf", pdfFile.absolute);
    }

    await writer.close();
    const stat = await fs.stat(temp.filePath);
    return {
      filePath: temp.filePath,
      fileName,
      size: stat.size,
      cleanup: temp.cleanup,
    };
  } catch (error) {
    await writer.abort().catch(() => undefined);
    await temp.cleanup();
    throw error;
  }
}

export interface BookExportInfo {
  ok: true;
  bookId: string;
  title: string;
  originalTitle: string;
  author: string;
  status: BookRecord["status"];
  chapters: number;
  translatedChapters: number;
  sourceType?: BookRecord["sourceType"];
  formats: Record<
    BookExportFormat,
    { url: string; relativeUrl: string; contentType: string }
  >;
}

/** Concise metadata + absolute/relative download URLs for the MCP tool. */
export async function describeBookExport(
  bookIdInput: string,
  baseUrl: string,
): Promise<BookExportInfo> {
  const book = await getExportableBook(bookIdInput);
  const base = String(baseUrl || "").replace(/\/+$/, "");
  const relativeBase = `/api/books/${book.id}/export`;
  const urlFor = (format: BookExportFormat) => `${base}${relativeBase}?format=${format}`;
  return {
    ok: true,
    bookId: book.id,
    title: book.titleZh || book.title,
    originalTitle: book.title,
    author: formatExportAuthor(book),
    status: book.status,
    chapters: book.chapters.length,
    translatedChapters: book.chapters.filter(
      (chapter) => (chapter.status ?? "pending") === "done",
    ).length,
    ...(book.sourceType ? { sourceType: book.sourceType } : {}),
    formats: {
      md: {
        url: urlFor("md"),
        relativeUrl: `${relativeBase}?format=md`,
        contentType: "text/markdown; charset=utf-8",
      },
      json: {
        url: urlFor("json"),
        relativeUrl: `${relativeBase}?format=json`,
        contentType: "application/json; charset=utf-8",
      },
      zip: {
        url: urlFor("zip"),
        relativeUrl: `${relativeBase}?format=zip`,
        contentType: "application/zip",
      },
    },
  };
}
