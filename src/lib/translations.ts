import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  initKf8File,
  initMobiFile,
  type Kf8,
  type Mobi,
} from "@lingo-reader/mobi-parser";
import {
  extractPdf,
  renderPdfCover,
  type PdfLayout,
  type PdfLayoutChapterBlock,
} from "@/lib/pdf";
import {
  buildTranslatedPdf,
  emptyPdfTranslationStore,
  flattenPdfTranslations,
  resolveBlockTranslation,
  type PdfTranslationStore,
} from "@/lib/pdf-layout";
import {
  deleteUpload,
  isTranslatableExtension,
  listUploads,
  resolveUpload,
  uploadFilePath,
  type UploadRecord,
} from "@/lib/uploads";
import { isWebhookConfigured, notifyWebhook } from "@/lib/webhook";
import { extractZipToDirectory } from "@/lib/unzip";
import { readTextFileWithin, resolveRegularFileWithin } from "@/lib/archive-files";
import { chapterRelativePath } from "@/lib/book-chapters";
import {
  AUDIT_LIST_LIMIT,
  CLAIM_DEFAULT_COUNT,
  CLAIM_DEFAULT_LEASE_SECONDS,
  CLAIM_MAX_COUNT,
  CLAIM_MAX_LEASE_SECONDS,
  IMAGE_WORKFLOW_FILE,
  IMAGE_WORKFLOW_VERSION,
  MAX_IMAGE_DIMENSION,
  PENDING_NAMES_LIMIT,
  RECENT_ERRORS_LIMIT,
  RECENT_HISTORY_LIMIT,
  appendWorkflowHistory,
  applyBookImageStatus,
  boundedNames,
  clampClaimCount,
  clampLeaseSeconds,
  createImageWorkflowEntry,
  isClaimExpired,
  isLeaseActive,
  normalizeImageWorkflowState,
  probeImageDimensions,
  renderCaptionImage,
  sanitizeWorkerLabel,
  type ImageWorkflowEntry,
  type ImageWorkflowMode,
  type ImageWorkflowState,
  type ImageWorkflowStatus,
} from "@/lib/image-workflow";


export const TRANSLATIONS_DIR =
  process.env.LIBREGET_TRANSLATION_DIR || path.resolve(process.cwd(), "translations");

const PDF_DOC_MAX_CHARS = Math.max(
  1200,
  Number(process.env.LIBREGET_PDF_DOC_MAX_CHARS) || 3600,
);

export type BookStatus = "translating" | "done" | "error";

export type PreprocessStage =
  | "queued"
  | "reading"
  | "unpacking"
  | "extracting"
  | "chapters"
  | "cover"
  | "writing"
  | "toc"
  | "done"
  | "error";

export interface PreprocessState {
  stage: PreprocessStage;
  label: string;
  progress: number;
  startedAt: string;
  updatedAt: string;
  retryable?: boolean;
}

type ExtractProgress = (update: {
  stage: PreprocessStage;
  label: string;
  progress: number;
}) => void | Promise<void>;

export interface ChapterRecord {
  id: string;
  index: number;
  title: string;
  sourceTitle?: string;
  file: string;
  sourceFile?: string;
  charCount: number;
  status?: "pending" | "done";
  revisionSeed?: string;
}

export interface BookRecord {
  id: string;
  uploadId: string;
  sourceName: string;
  title: string;
  titleZh: string;
  author?: string;
  authorZh?: string;
  sourceLang?: string;
  targetLang: string;
  status: BookStatus;
  progress: number;
  message?: string;
  totalDocuments: number;
  translatedDocuments: number;
  createdAt: string;
  updatedAt: string;
  translationMode?: "model" | "google";
  sourceType?: "epub" | "pdf" | "mobi";
  coverFile?: string;
  coverMime?: string;
  currentBatch?: number[];
  translatedImages?: string[];
  skippedImages?: string[];
  /** Derived on read (listBooks / getBook): image files extracted under images/. */
  imageCount?: number;
  imagesTranslated?: number;
  imagesSkipped?: number;
  pdfLayout?: boolean;
  pdfPageCount?: number;
  translatedPdfFile?: string;
  translatedPdfUpdatedAt?: string;
  pdfBuildError?: string;
  preprocess?: PreprocessState;
  chapters: ChapterRecord[];
}

export interface BookImageInfo {
  name: string;
  path: string;
  url: string;
  size: number;
  mime: string;
  translated: boolean;
  skipped: boolean;
  status?: ImageWorkflowStatus;
  mode?: ImageWorkflowMode | null;
  attempts?: number;
  claimedBy?: string | null;
  leaseExpiry?: string | null;
  lastError?: string | null;
  note?: string | null;
  updatedAt?: string | null;
  width?: number | null;
  height?: number | null;
  originalBackup?: boolean;
  originalUrl?: string;
  thumbUrl?: string;
}

export interface VfsEntry {
  name: string;
  displayName: string;
  path: string;
  type: "directory" | "file";
  size?: number;
  mime?: string;
  bookId?: string;
  chapterId?: string;
}

interface ExtractedBlock {
  id?: string;
  text: string;
  kind: "heading" | "paragraph" | "image";
  level?: number;
  imageSrc?: string;
  imageAlt?: string;
  imageId?: string;
  layoutBlockId?: string;
  layoutPart?: number;
  layoutParts?: number;
}

interface ExtractedImage {
  id: string;
  data: Buffer;
  mime: string;
}

interface ExtractedDocument {
  href: string;
  blocks: ExtractedBlock[];
  pageNumber?: number;
  part?: number;
  parts?: number;
  tocTitle?: string;
}

interface CoverImage {
  data: Buffer;
  ext: string;
  mime: string;
}

interface ExtractedBook {
  title?: string;
  author?: string;
  language?: string;
  documents: ExtractedDocument[];
  sourceType: "epub" | "pdf" | "mobi";
  cover?: CoverImage;
  images?: ExtractedImage[];
  layout?: PdfLayout;
}

interface TranslationFlight {
  result: Promise<BookRecord>;
  preprocessing?: Promise<BookRecord>;
}

const inFlight = new Map<string, TranslationFlight>();
const cancelledBookIds = new Set<string>();

function bookDir(id: string): string {
  return path.join(TRANSLATIONS_DIR, id);
}

export function validateBookId(id: string): string {
  if (!/^[a-f0-9]{12}$/i.test(id)) throw new Error("Invalid book id");
  return id.toLowerCase();
}

const bookLocks = new Map<string, Promise<unknown>>();

export async function withBookLock<T>(bookId: string, task: () => Promise<T>): Promise<T> {
  const previous = bookLocks.get(bookId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(task);
  const tail = run.catch(() => undefined);
  bookLocks.set(bookId, tail);
  try {
    return await run;
  } finally {
    if (bookLocks.get(bookId) === tail) bookLocks.delete(bookId);
  }
}

async function writeAtomic(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await fs.writeFile(tmpPath, content, "utf8");
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await writeAtomic(filePath, JSON.stringify(data, null, 2));
}

async function readBookRecord(id: string): Promise<BookRecord | null> {
  let safeId: string;
  try {
    safeId = validateBookId(id);
  } catch {
    return null;
  }
  try {
    const raw = await fs.readFile(path.join(bookDir(safeId), "book.json"), "utf8");
    const book = JSON.parse(raw) as BookRecord;
    const legacyDone = book.status === "done";
    return {
      ...book,
      chapters: (book.chapters ?? []).map((chapter) => ({
        ...chapter,
        status:
          chapter.status ??
          (legacyDone || chapter.charCount > 0 ? "done" : "pending"),
      })),
    };
  } catch {
    return null;
  }
}

export async function listBooks(): Promise<BookRecord[]> {
  await initializePreprocessing();
  await fs.mkdir(TRANSLATIONS_DIR, { recursive: true });
  let uploadIds: Set<string> | null = null;
  try {
    uploadIds = new Set((await listUploads()).map((upload) => upload.id));
  } catch {
    uploadIds = null;
  }
  // A book directory may briefly be at its rollback path during publication.
  const ids = new Set(inFlight.keys());
  const entries = await fs.readdir(TRANSLATIONS_DIR, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory() && /^[a-f0-9]{12}$/.test(entry.name)) ids.add(entry.name);
  }
  const books: BookRecord[] = [];
  for (const id of ids) {
    const book = await withBookLock(id, async () => {
      if (uploadIds && !uploadIds.has(id) && !(await resolveUpload(id))) {
        // Recheck under the publication lock: the upload listing is a snapshot.
        await deleteBookUnlocked(id);
        return null;
      }
      const current = await readBookStatus(id);
      return current ? withImageCounts(current) : null;
    });
    if (book) books.push(book);
  }
  return books.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function getBook(id: string): Promise<BookRecord | null> {
  if (!/^[a-f0-9]{12}$/i.test(id)) return null;
  const bookId = validateBookId(id);
  await initializePreprocessing();
  return withBookLock(bookId, async () => {
    const book = await readBookStatus(bookId);
    return book ? withImageCounts(book) : null;
  });
}

export async function deleteBook(id: string): Promise<BookRecord | null> {
  if (!/^[a-f0-9]{12}$/i.test(id)) return null;
  const bookId = validateBookId(id);
  await initializePreprocessing();
  return withBookLock(bookId, () => deleteBookUnlocked(bookId));
}

export async function deleteBookUpload(idOrName: string): Promise<UploadRecord | null> {
  await initializePreprocessing();
  const upload = await resolveUpload(idOrName);
  if (!upload) return null;
  return withBookLock(upload.id, async () => {
    const deleted = await deleteUpload(upload.storedName);
    if (deleted) await deleteBookUnlocked(upload.id);
    return deleted;
  });
}

async function deleteBookUnlocked(id: string): Promise<BookRecord | null> {
  const book = await readBookStatus(id);
  if (!book) return null;
  // Remove any rollback copy before removing the live directory so startup
  // cannot mistake deletion for an interrupted publication.
  await fs.rm(preprocessPreviousDir(id), { recursive: true, force: true });
  await fs.rm(bookDir(id), { recursive: true, force: true });
  cancelledBookIds.add(id);
  inFlight.delete(id);
  return book;
}

export async function ensureBookCover(
  idOrName: string,
): Promise<{ data: Buffer; mime: string } | null> {
  let bookId: string;
  try {
    bookId = validateBookId(idOrName);
  } catch {
    return null;
  }
  return withBookLock(bookId, async () => {
    const book = await readBookRecord(bookId);
    if (!book) return null;
    if (book.coverFile) {
      try {
        const file = await resolveRegularFileWithin(bookDir(bookId), book.coverFile);
        if (file) {
          return {
            data: await fs.readFile(file.absolute),
            mime: book.coverMime || IMAGE_MIME_BY_EXT[path.extname(book.coverFile).toLowerCase()] || "image/jpeg",
          };
        }
      } catch {
        // Regenerate below if the cached cover file is missing.
      }
    }
    for (const candidate of ["cover.jpg", "cover.jpeg", "cover.png", "cover.webp", "cover.gif"]) {
      try {
        const file = await resolveRegularFileWithin(bookDir(bookId), candidate);
        if (file) {
          return {
            data: await fs.readFile(file.absolute),
            mime: IMAGE_MIME_BY_EXT[path.extname(candidate).toLowerCase()] || "image/jpeg",
          };
        }
      } catch {
        // Try the next cached cover file name.
      }
    }
    const upload = await resolveUpload(book.uploadId);
    if (!upload) return null;
    let cover: CoverImage | null = null;
    try {
      const ext = upload.extension.toLowerCase();
      if (ext === ".pdf") {
        cover = await renderPdfCover(uploadFilePath(upload));
      } else if (ext === ".epub") {
        cover = await extractEpubCover(uploadFilePath(upload));
      } else if (ext === ".mobi" || ext === ".azw3") {
        cover = await extractMobiCover(uploadFilePath(upload));
      }
    } catch (error) {
      console.error("[cover] extract failed", bookId, error);
    }
    if (!cover) return null;
    const coverFile = `cover.${cover.ext}`;
    await fs.writeFile(path.join(bookDir(bookId), coverFile), cover.data);
    return { data: cover.data, mime: cover.mime };
  });
}

/* ------------------------------------------------------------------ */
/* HTML / EPUB helpers                                                 */
/* ------------------------------------------------------------------ */

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  bull: "•",
  middot: "·",
  copy: "©",
  reg: "®",
  trade: "™",
  eacute: "é",
  egrave: "è",
  ouml: "ö",
  uuml: "ü",
  auml: "ä",
  szlig: "ß",
};

function decodeEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&([a-z][a-z0-9]+);/gi, (match, name) => NAMED_ENTITIES[name] ?? NAMED_ENTITIES[name.toLowerCase()] ?? match);
}

function htmlToText(fragment: string): string {
  return decodeEntities(
    fragment
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

function isHeadingText(text: string, tag: string): boolean {
  if (/^h[1-6]$/i.test(tag)) return true;
  if (/^(chapter|part|introduction|conclusion|acknowledgments?|notes|contents|epilogue|prologue|about the author|title page|copyright)\b/i.test(text)) {
    return true;
  }
  if (text.length <= 90 && /^[“"'‘]?[A-Z0-9][^.!?]*[”"'’]?$/.test(text) && !/[.!?]$/.test(text)) {
    return true;
  }
  return false;
}

const BLOCK_TAGS = new Set([
  "p",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "div",
]);

function decodeHtmlAttr(value: string): string {
  return decodeEntities(value).trim();
}

function extractBlocksFromXhtml(html: string): ExtractedBlock[] {
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  const body = (bodyMatch ? bodyMatch[1] : html)
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
  const blocks: ExtractedBlock[] = [];
  const tagStack: string[] = [];
  let buffer = "";
  const currentBlockTag = (): string | null => {
    for (let i = tagStack.length - 1; i >= 0; i -= 1) {
      if (BLOCK_TAGS.has(tagStack[i])) return tagStack[i];
    }
    return null;
  };
  const flush = () => {
    const text = decodeEntities(buffer).replace(/\s+/g, " ").trim();
    buffer = "";
    if (!text || text.length < 2) return;
    const previous = blocks[blocks.length - 1];
    if (previous && previous.kind !== "image" && previous.text === text) return;
    const tag = currentBlockTag() ?? "p";
    const heading = isHeadingText(text, tag);
    blocks.push({
      text,
      kind: heading ? "heading" : "paragraph",
      level: /^h[1-6]$/i.test(tag) ? Number(tag.slice(1)) : undefined,
    });
  };
  const tokenPattern = /<[^>]+>|[^<]+/g;
  let token: RegExpExecArray | null;
  while ((token = tokenPattern.exec(body)) !== null) {
    const piece = token[0];
    if (!piece.startsWith("<")) {
      buffer += piece;
      continue;
    }
    const closing = /^<\s*\//.test(piece);
    const nameMatch = /^<\s*\/?\s*([a-zA-Z0-9:_-]+)/.exec(piece);
    const name = nameMatch ? nameMatch[1].toLowerCase() : "";
    if (!name) continue;
    if (!closing && (name === "img" || name === "image")) {
      const srcMatch =
        /\bsrc\s*=\s*["']([^"']+)["']/i.exec(piece) ??
        /\b(?:xlink:)?href\s*=\s*["']([^"']+)["']/i.exec(piece);
      const altMatch = /\balt\s*=\s*["']([^"']*)["']/i.exec(piece)?.[1];
      flush();
      if (srcMatch?.[1]) {
        const alt = altMatch ? decodeHtmlAttr(altMatch) : "";
        blocks.push({
          text: alt || "图片",
          kind: "image",
          imageSrc: decodeHtmlAttr(srcMatch[1]),
          imageAlt: alt,
        });
      }
      continue;
    }
    if (name === "br") {
      buffer += " ";
      continue;
    }
    if (!BLOCK_TAGS.has(name)) continue;
    if (!closing) {
      if (!/\/\s*>$/.test(piece)) {
        flush();
        tagStack.push(name);
      }
    } else {
      flush();
      const stackIndex = tagStack.lastIndexOf(name);
      if (stackIndex >= 0) tagStack.length = stackIndex;
    }
  }
  flush();
  return blocks;
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
};

function parseOpf(opf: string): {
  title: string;
  author?: string;
  language?: string;
  spine: string[];
  coverHref?: string;
} {
  const title =
    decodeEntities(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i.exec(opf)?.[1] ?? "").trim() ||
    "Untitled Book";
  const author =
    decodeEntities(/<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/i.exec(opf)?.[1] ?? "").trim() ||
    undefined;
  const language =
    decodeEntities(/<dc:language[^>]*>([\s\S]*?)<\/dc:language>/i.exec(opf)?.[1] ?? "").trim() ||
    undefined;
  const manifest = new Map<
    string,
    { href: string; mediaType?: string; properties?: string }
  >();
  for (const item of opf.matchAll(/<item\b[^>]*>/gi)) {
    const tag = item[0];
    const id = /\bid="([^"]+)"/i.exec(tag)?.[1];
    const href = /\bhref="([^"]+)"/i.exec(tag)?.[1];
    const mediaType = /\bmedia-type="([^"]+)"/i.exec(tag)?.[1];
    const properties = /\bproperties="([^"]+)"/i.exec(tag)?.[1];
    if (id && href) {
      manifest.set(id, { href: decodeEntities(href), mediaType, properties });
    }
  }
  const spine: string[] = [];
  for (const itemref of opf.matchAll(/<itemref\b[^>]*>/gi)) {
    const idref = /\bidref="([^"]+)"/i.exec(itemref[0])?.[1];
    if (!idref) continue;
    const href = manifest.get(idref)?.href;
    if (href) spine.push(href);
  }

  const metaCoverId =
    /<meta\b[^>]*\bname="cover"[^>]*\bcontent="([^"]+)"/i.exec(opf)?.[1] ??
    /<meta\b[^>]*\bcontent="([^"]+)"[^>]*\bname="cover"/i.exec(opf)?.[1];
  let coverHref = metaCoverId ? manifest.get(metaCoverId)?.href : undefined;
  if (!coverHref) {
    for (const item of manifest.values()) {
      if (item.properties?.split(/\s+/).includes("cover-image")) {
        coverHref = item.href;
        break;
      }
    }
  }
  if (!coverHref) {
    for (const [id, item] of manifest) {
      if (item.mediaType?.startsWith("image/") && /cover/i.test(`${id} ${item.href}`)) {
        coverHref = item.href;
        break;
      }
    }
  }
  if (!coverHref) {
    for (const item of manifest.values()) {
      if (item.mediaType?.startsWith("image/")) {
        coverHref = item.href;
        break;
      }
    }
  }
  return { title, author, language, spine, coverHref };
}

async function findEpubCoverFile(
  tempDir: string,
  opfPath: string,
  coverHref?: string,
): Promise<string | null> {
  const root = path.resolve(tempDir);
  const isInside = (candidate: string) =>
    candidate === root || candidate.startsWith(`${root}${path.sep}`);
  const tryCandidate = async (candidate: string): Promise<string | null> => {
    if (!isInside(candidate)) return null;
    const ext = path.extname(candidate).toLowerCase();
    if (IMAGE_MIME_BY_EXT[ext]) {
      try {
        await fs.access(candidate);
        return candidate;
      } catch {
        return null;
      }
    }
    if (ext === ".xhtml" || ext === ".html" || ext === ".htm") {
      try {
        const html = await fs.readFile(candidate, "utf8");
        const imgSrc =
          /<img\b[^>]*\bsrc=["']([^"']+)["']/i.exec(html)?.[1] ??
          /<image\b[^>]*\b(?:xlink:)?href=["']([^"']+)["']/i.exec(html)?.[1];
        if (imgSrc) {
          const resolved = path.resolve(
            path.dirname(candidate),
            decodeEntities(imgSrc).split("#")[0],
          );
          const imageExt = path.extname(resolved).toLowerCase();
          if (isInside(resolved) && IMAGE_MIME_BY_EXT[imageExt]) {
            try {
              await fs.access(resolved);
              return resolved;
            } catch {
              // fall through
            }
          }
        }
      } catch {
        // fall through
      }
    }
    return null;
  };

  if (coverHref) {
    const direct = await tryCandidate(
      path.resolve(path.dirname(opfPath), decodeEntities(coverHref).split("#")[0]),
    );
    if (direct) return direct;
  }

  // Fallback: scan for a file named cover.* anywhere in the extracted EPUB.
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (/^cover\.(jpe?g|png|webp|gif)$/i.test(entry.name)) {
        return full;
      }
    }
  }
  return null;
}

async function extractEpubCover(filePath: string): Promise<CoverImage | null> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "shuyi-cover-"));
  try {
    await extractZipToDirectory(filePath, tempDir);
    const container = await fs.readFile(path.join(tempDir, "META-INF", "container.xml"), "utf8");
    const rootfile = /full-path="([^"]+)"/i.exec(container)?.[1];
    if (!rootfile) return null;
    const opfPath = path.join(tempDir, rootfile);
    const opf = await fs.readFile(opfPath, "utf8");
    const parsed = parseOpf(opf);
    const coverFile = await findEpubCoverFile(tempDir, opfPath, parsed.coverHref);
    if (!coverFile) return null;
    const data = await fs.readFile(coverFile);
    const ext = path.extname(coverFile).toLowerCase().replace(/^\./, "") || "jpg";
    const mime = IMAGE_MIME_BY_EXT[`.${ext}`] ?? "image/jpeg";
    return { data, ext, mime };
  } catch (error) {
    console.error("[epub] cover extract failed", error);
    return null;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function extractEpub(
  filePath: string,
  onProgress?: ExtractProgress,
): Promise<{
  title: string;
  author?: string;
  language?: string;
  documents: ExtractedDocument[];
  cover?: CoverImage;
}> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "shuyi-epub-"));
  try {
    await extractZipToDirectory(filePath, tempDir);
    await onProgress?.({
      stage: "unpacking",
      label: "正在解析 EPUB 目录结构…",
      progress: 12,
    });
    const container = await fs.readFile(path.join(tempDir, "META-INF", "container.xml"), "utf8");
    const rootfile = /full-path="([^"]+)"/i.exec(container)?.[1];
    if (!rootfile) throw new Error("EPUB container.xml missing rootfile");
    const opfPath = path.join(tempDir, rootfile);
    const opfDir = path.dirname(opfPath);
    const opf = await fs.readFile(opfPath, "utf8");
    const parsed = parseOpf(opf);
    const documents: ExtractedDocument[] = [];
    const images: ExtractedImage[] = [];
    let leadingBlocks: ExtractedBlock[] = [];
    const imageIdByFile = new Map<string, string>();
    const root = path.resolve(tempDir);
    const isInside = (candidate: string) =>
      candidate === root || candidate.startsWith(`${root}${path.sep}`);
    for (let spineIndex = 0; spineIndex < parsed.spine.length; spineIndex += 1) {
      const href = parsed.spine[spineIndex];
      await onProgress?.({
        stage: "chapters",
        label: `正在提取章节与图片（${spineIndex + 1}/${parsed.spine.length}）…`,
        progress: 15 + Math.round((spineIndex / Math.max(1, parsed.spine.length)) * 55),
      });
      const cleanHref = href.split("#")[0];
      const file = path.resolve(opfDir, cleanHref);
      if (!isInside(file)) continue;
      let html: string;
      try {
        html = await fs.readFile(file, "utf8");
      } catch {
        continue;
      }
      const blocks = extractBlocksFromXhtml(html);
      for (const block of blocks) {
        if (block.kind !== "image" || !block.imageSrc) continue;
        const rawSrc = block.imageSrc.split("#")[0];
        let resolved = path.resolve(path.dirname(file), rawSrc);
        if (!isInside(resolved)) {
          try {
            resolved = path.resolve(path.dirname(file), decodeURIComponent(rawSrc));
          } catch {
            // keep original resolution
          }
        }
        const ext = path.extname(resolved).toLowerCase();
        const mime = IMAGE_MIME_BY_EXT[ext];
        if (!mime || !isInside(resolved)) {
          block.text = `[图片占位]${block.imageAlt ? ` ${block.imageAlt}` : ""}`;
          continue;
        }
        try {
          let imageId = imageIdByFile.get(resolved);
          if (!imageId) {
            const data = await fs.readFile(resolved);
            imageId = `img-${String(images.length + 1).padStart(4, "0")}${ext}`;
            images.push({ id: imageId, data, mime });
            imageIdByFile.set(resolved, imageId);
          }
          block.imageId = imageId;
          delete block.imageSrc;
        } catch {
          block.text = `[图片占位]${block.imageAlt ? ` ${block.imageAlt}` : ""}`;
        }
      }
      if (blocks.length === 0) continue;
      const hasText = blocks.some((block) => block.kind !== "image");
      if (!hasText) {
        // Image-only spine pages (cover, full-page illustrations) are merged
        // into the adjacent chapter instead of becoming their own chapter.
        if (documents.length > 0) {
          documents[documents.length - 1].blocks.push(...blocks);
        } else {
          leadingBlocks.push(...blocks);
        }
        continue;
      }
      if (leadingBlocks.length > 0) {
        blocks.unshift(...leadingBlocks);
        leadingBlocks = [];
      }
      documents.push({ href: cleanHref, blocks });
    }
    await onProgress?.({
      stage: "cover",
      label: "正在提取封面…",
      progress: 78,
    });
    let cover: CoverImage | undefined;
    const coverFile = await findEpubCoverFile(tempDir, opfPath, parsed.coverHref);
    if (coverFile) {
      try {
        const data = await fs.readFile(coverFile);
        const ext = path.extname(coverFile).toLowerCase().replace(/^\./, "") || "jpg";
        const mime = IMAGE_MIME_BY_EXT[`.${ext}`] ?? "image/jpeg";
        cover = { data, ext, mime };
      } catch {
        // Cover is optional; continue without it.
      }
    }
    return {
      title: parsed.title,
      author: parsed.author,
      language: parsed.language,
      documents,
      cover,
      images,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/* ------------------------------------------------------------------ */
/* MOBI / KF8 helpers                                                  */
/* ------------------------------------------------------------------ */

type MobiParser = Mobi | Kf8;

interface MobiTocNode {
  label: string;
  href: string;
  children?: MobiTocNode[];
}

async function openMobiParser(filePath: string, resourceDir: string): Promise<MobiParser> {
  let version: number | null = null;
  try {
    const handle = await fs.open(filePath, "r");
    try {
      const head = Buffer.alloc(86);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      if (bytesRead >= 86) {
        const numRecords = head.readUInt16BE(76);
        const firstRecord = head.readUInt32BE(78);
        if (numRecords > 0 && firstRecord > 0) {
          const recordHead = Buffer.alloc(24);
          const read = await handle.read(recordHead, 0, recordHead.length, firstRecord + 16);
          if (
            read.bytesRead >= 24 &&
            recordHead.subarray(0, 4).toString("latin1") === "MOBI"
          ) {
            version = recordHead.readUInt32BE(20);
          }
        }
      }
    } finally {
      await handle.close();
    }
  } catch {
    // Fall back to trying both parsers below.
  }
  const preferKf8 = version !== null && version >= 8;
  try {
    return preferKf8
      ? await initKf8File(filePath, resourceDir)
      : await initMobiFile(filePath, resourceDir);
  } catch (error) {
    try {
      return preferKf8
        ? await initMobiFile(filePath, resourceDir)
        : await initKf8File(filePath, resourceDir);
    } catch {
      throw error;
    }
  }
}

function mobiMetadataFields(metadata: {
  title?: string;
  author?: string[];
  language?: string;
}): { title: string; author?: string; language?: string } {
  const title = decodeEntities(String(metadata.title ?? "")).trim() || "Untitled Book";
  const author =
    (metadata.author ?? [])
      .map((name) => decodeEntities(String(name ?? "")).trim())
      .filter(Boolean)
      .join(", ") || undefined;
  const rawLanguage = decodeEntities(String(metadata.language ?? "")).trim();
  const language = rawLanguage && rawLanguage !== "unknown" ? rawLanguage : undefined;
  return { title, author, language };
}

function coverFromFile(filePath: string, data: Buffer): CoverImage {
  const ext = path.extname(filePath).toLowerCase().replace(/^\./, "") || "jpg";
  const mime = IMAGE_MIME_BY_EXT[`.${ext}`] ?? "image/jpeg";
  return { data, ext, mime };
}

async function extractMobiCover(filePath: string): Promise<CoverImage | null> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "shuyi-mobi-cover-"));
  let parser: MobiParser | null = null;
  try {
    parser = await openMobiParser(filePath, tempDir);
    const coverPath = parser.getCoverImage();
    if (!coverPath) return null;
    const root = path.resolve(tempDir);
    const resolved = path.resolve(coverPath);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) return null;
    const data = await fs.readFile(resolved);
    return coverFromFile(resolved, data);
  } catch (error) {
    console.error("[mobi] cover extract failed", error);
    return null;
  } finally {
    try {
      parser?.destroy();
    } catch {
      // Ignore cleanup errors.
    }
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function extractMobi(
  filePath: string,
  onProgress?: ExtractProgress,
): Promise<{
  title: string;
  author?: string;
  language?: string;
  documents: ExtractedDocument[];
  cover?: CoverImage;
  images: ExtractedImage[];
}> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "shuyi-mobi-"));
  let parser: MobiParser | null = null;
  try {
    parser = await openMobiParser(filePath, tempDir);
    await onProgress?.({
      stage: "unpacking",
      label: "正在解析 MOBI 目录结构…",
      progress: 12,
    });
    const metadata = mobiMetadataFields(parser.getMetadata());
    const spine = parser.getSpine() as Array<{
      id: string;
      start?: number;
      end?: number;
    }>;
    const toc = parser.getToc() as MobiTocNode[];

    const tocTitleById = new Map<string, string>();
    const visitToc = (items: MobiTocNode[]) => {
      for (const item of items ?? []) {
        const label = decodeEntities(String(item?.label ?? ""))
          .replace(/\s+/g, " ")
          .trim();
        if (label && item?.href) {
          let chapterId: string | undefined;
          try {
            chapterId = parser?.resolveHref(item.href)?.id;
          } catch {
            // Fall back to filepos matching below.
          }
          if (!chapterId) {
            const fileposMatch = /filepos:(\d+)/i.exec(item.href);
            if (fileposMatch) {
              const pos = Number(fileposMatch[1]);
              const target =
                spine.find((chapter) => {
                  const start = chapter.start ?? 0;
                  const end = chapter.end ?? Number.POSITIVE_INFINITY;
                  return pos >= start && pos < end;
                }) ??
                spine.find((chapter) => (chapter.end ?? Number.POSITIVE_INFINITY) > pos);
              chapterId = target?.id;
            }
          }
          if (chapterId && !tocTitleById.has(chapterId)) {
            tocTitleById.set(chapterId, label);
          }
        }
        if (item?.children?.length) visitToc(item.children);
      }
    };
    visitToc(toc);

    const documents: ExtractedDocument[] = [];
    const images: ExtractedImage[] = [];
    const imageIdByFile = new Map<string, string>();
    let leadingBlocks: ExtractedBlock[] = [];
    const root = path.resolve(tempDir);
    const isInside = (candidate: string) =>
      candidate === root || candidate.startsWith(`${root}${path.sep}`);

    for (let spineIndex = 0; spineIndex < spine.length; spineIndex += 1) {
      const chapter = spine[spineIndex];
      await onProgress?.({
        stage: "chapters",
        label: `正在提取章节与图片（${spineIndex + 1}/${spine.length}）…`,
        progress: 15 + Math.round((spineIndex / Math.max(1, spine.length)) * 55),
      });
      let processed;
      try {
        processed = parser.loadChapter(chapter.id);
      } catch (error) {
        console.error("[mobi] chapter load failed", chapter.id, error);
        continue;
      }
      if (!processed?.html) continue;
      const blocks = extractBlocksFromXhtml(processed.html);
      for (const block of blocks) {
        if (block.kind !== "image" || !block.imageSrc) continue;
        const rawSrc = block.imageSrc.split("#")[0].split("?")[0];
        let resolved = path.isAbsolute(rawSrc)
          ? path.resolve(rawSrc)
          : path.resolve(tempDir, rawSrc);
        if (!isInside(resolved)) {
          try {
            resolved = path.resolve(tempDir, decodeURIComponent(rawSrc));
          } catch {
            // keep original resolution
          }
        }
        const ext = path.extname(resolved).toLowerCase();
        const mime = IMAGE_MIME_BY_EXT[ext];
        if (!mime || !isInside(resolved)) {
          block.text = `[图片占位]${block.imageAlt ? ` ${block.imageAlt}` : ""}`;
          continue;
        }
        try {
          let imageId = imageIdByFile.get(resolved);
          if (!imageId) {
            const data = await fs.readFile(resolved);
            imageId = `img-${String(images.length + 1).padStart(4, "0")}${ext}`;
            images.push({ id: imageId, data, mime });
            imageIdByFile.set(resolved, imageId);
          }
          block.imageId = imageId;
          delete block.imageSrc;
        } catch {
          block.text = `[图片占位]${block.imageAlt ? ` ${block.imageAlt}` : ""}`;
        }
      }
      if (blocks.length === 0) continue;
      const hasText = blocks.some((block) => block.kind !== "image");
      if (!hasText) {
        // Image-only spine pages (cover, full-page illustrations) are merged
        // into the adjacent chapter instead of becoming their own chapter.
        if (documents.length > 0) {
          documents[documents.length - 1].blocks.push(...blocks);
        } else {
          leadingBlocks.push(...blocks);
        }
        continue;
      }
      if (leadingBlocks.length > 0) {
        blocks.unshift(...leadingBlocks);
        leadingBlocks = [];
      }
      documents.push({
        href: `chapter-${chapter.id}`,
        blocks,
        tocTitle: tocTitleById.get(chapter.id),
      });
    }
    if (documents.length === 0 && leadingBlocks.length > 0) {
      // A pure-image book still needs a document so its images are not lost.
      documents.push({ href: "chapter-0", blocks: leadingBlocks });
    }

    await onProgress?.({
      stage: "cover",
      label: "正在提取封面…",
      progress: 78,
    });
    let cover: CoverImage | undefined;
    try {
      const coverPath = parser.getCoverImage();
      if (coverPath) {
        const resolved = path.resolve(coverPath);
        if (isInside(resolved)) {
          const data = await fs.readFile(resolved);
          cover = coverFromFile(resolved, data);
        }
      }
    } catch {
      // Cover is optional; fall back to the first extracted image below.
    }
    if (!cover && images.length > 0) {
      const first = images[0];
      const ext = path.extname(first.id).toLowerCase().replace(/^\./, "") || "jpg";
      cover = { data: first.data, ext, mime: first.mime };
    }

    return {
      title: metadata.title,
      author: metadata.author,
      language: metadata.language,
      documents,
      cover,
      images,
    };
  } finally {
    try {
      parser?.destroy();
    } catch {
      // Ignore cleanup errors.
    }
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function extractMobiBook(
  filePath: string,
  onProgress?: ExtractProgress,
): Promise<ExtractedBook> {
  try {
    const mobi = await extractMobi(filePath, onProgress);
    return { ...mobi, sourceType: "mobi" };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`MOBI 解析失败：${detail}`);
  }
}

function stripBookExtension(name: string): string {
  return (
    String(name || "Untitled Book").replace(/\.(epub|pdf|mobi|azw3)$/i, "").trim() ||
    "Untitled Book"
  );
}

function splitTextToChunks(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const sentences = text.split(/(?<=[.!?。！？])\s+/);
  const chunks: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      if (current) {
        chunks.push(current);
        current = "";
      }
      for (let i = 0; i < sentence.length; i += maxChars) {
        chunks.push(sentence.slice(i, i + maxChars));
      }
      continue;
    }
    if (current && current.length + 1 + sentence.length > maxChars) {
      chunks.push(current);
      current = sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function pdfPageToDocuments(page: {
  pageNumber: number;
  blocks: ExtractedBlock[];
}): ExtractedDocument[] {
  const totalChars = page.blocks.reduce((sum, block) => sum + block.text.length, 0);
  if (totalChars === 0) return [];
  if (totalChars <= PDF_DOC_MAX_CHARS) {
    return [
      {
        href: `page-${page.pageNumber}`,
        blocks: page.blocks.map((block) => ({
          ...block,
          ...(block.id
            ? { layoutBlockId: block.id, layoutPart: 0, layoutParts: 1 }
            : {}),
        })),
        pageNumber: page.pageNumber,
      },
    ];
  }

  const documents: ExtractedDocument[] = [];
  let currentBlocks: ExtractedBlock[] = [];
  let currentChars = 0;
  const flush = () => {
    if (currentBlocks.length === 0) return;
    documents.push({
      href: `page-${page.pageNumber}-${documents.length + 1}`,
      blocks: currentBlocks,
      pageNumber: page.pageNumber,
    });
    currentBlocks = [];
    currentChars = 0;
  };

  for (const block of page.blocks) {
    const pieces =
      block.text.length > PDF_DOC_MAX_CHARS
        ? splitTextToChunks(block.text, PDF_DOC_MAX_CHARS)
        : [block.text];
    for (let i = 0; i < pieces.length; i += 1) {
      const text = pieces[i];
      const kind = block.kind === "heading" && i === 0 ? "heading" : "paragraph";
      if (currentBlocks.length > 0 && currentChars + text.length > PDF_DOC_MAX_CHARS) {
        flush();
      }
      currentBlocks.push({
        text,
        kind,
        level: kind === "heading" ? block.level : undefined,
        ...(block.id
          ? {
              layoutBlockId: block.id,
              layoutPart: i,
              layoutParts: pieces.length,
            }
          : {}),
      });
      currentChars += text.length;
    }
  }
  flush();

  if (documents.length > 1) {
    documents.forEach((doc, index) => {
      doc.part = index + 1;
      doc.parts = documents.length;
    });
  }
  return documents;
}

async function extractPdfBook(
  filePath: string,
  onProgress?: ExtractProgress,
): Promise<ExtractedBook> {
  const pdf = await extractPdf(filePath, async (page, total) => {
    await onProgress?.({
      stage: "extracting",
      label: `正在解析 PDF 页面（${page}/${total}）…`,
      progress: 10 + Math.round((page / Math.max(1, total)) * 60),
    });
  });
  const documents: ExtractedDocument[] = [];
  for (const page of pdf.pages) {
    documents.push(...pdfPageToDocuments(page));
  }
  await onProgress?.({
    stage: "cover",
    label: "正在生成 PDF 封面…",
    progress: 78,
  });
  const cover = (await renderPdfCover(filePath)) ?? undefined;
  return {
    title: pdf.title,
    author: pdf.author,
    language: pdf.language,
    documents,
    sourceType: "pdf",
    cover,
    layout: pdf.layout,
  };
}

function friendlyPreprocessError(
  sourceType: "epub" | "pdf" | "mobi",
  rawMessage: string,
): string {
  if (/[\u4e00-\u9fff]/.test(rawMessage) && rawMessage.length <= 120) {
    return rawMessage;
  }
  if (/password|encrypt/i.test(rawMessage)) {
    return "文件受密码保护，无法解析";
  }
  if (sourceType === "pdf") {
    return "PDF 解析失败：文件可能已损坏或不是有效的 PDF 文件";
  }
  if (sourceType === "mobi") {
    return "MOBI 解析失败：文件可能已损坏或不是有效的 MOBI / AZW3 文件";
  }
  return "EPUB 解析失败：文件可能已损坏或不是有效的 EPUB 文件";
}

async function extractBook(
  upload: UploadRecord,
  onProgress?: ExtractProgress,
): Promise<ExtractedBook> {
  const extension = upload.extension.toLowerCase();
  if (extension === ".pdf") {
    return extractPdfBook(uploadFilePath(upload), onProgress);
  }
  if (extension === ".mobi" || extension === ".azw3") {
    return extractMobiBook(uploadFilePath(upload), onProgress);
  }
  const epub = await extractEpub(uploadFilePath(upload), onProgress);
  return { ...epub, sourceType: "epub" };
}

/* ------------------------------------------------------------------ */
/* Per-book glossary                                                   */
/* ------------------------------------------------------------------ */

export interface GlossaryEntry {
  source: string;
  target: string;
  note?: string;
  category?: string;
}

export interface GlossaryConflict {
  source: string;
  current: GlossaryEntry | null;
}

export class EditConflict extends Error {
  readonly code = "edit_conflict";
  readonly details: { currentRevision: string } | { conflicts: GlossaryConflict[] };

  constructor(message: string, details: EditConflict["details"]) {
    super(message);
    this.details = details;
  }
}

export interface BookGlossary {
  version: 1;
  entries: GlossaryEntry[];
  updatedAt?: string;
}

function glossaryPath(bookId: string): string {
  return path.join(bookDir(bookId), "glossary.json");
}

function glossaryKey(source: string): string {
  return source.trim().toLowerCase();
}

function sameGlossaryEntry(a: GlossaryEntry | null, b: GlossaryEntry | null): boolean {
  return a === b || (a !== null && b !== null &&
    a.source === b.source && a.target === b.target &&
    (a.note ?? "") === (b.note ?? "") && (a.category ?? "") === (b.category ?? ""));
}

async function readBookGlossary(
  bookId: string,
): Promise<{ glossary: BookGlossary; exists: boolean }> {
  try {
    const raw = await fs.readFile(glossaryPath(bookId), "utf8");
    const parsed = JSON.parse(raw) as Partial<BookGlossary>;
    const entries = new Map<string, GlossaryEntry>();
    for (const item of Array.isArray(parsed?.entries) ? parsed.entries : []) {
      const source = String(item?.source ?? "").trim();
      const target = String(item?.target ?? "").trim();
      if (!source || !target) continue;
      const note = typeof item?.note === "string" ? item.note.trim() : "";
      const category = typeof item?.category === "string" ? item.category.trim() : "";
      entries.set(glossaryKey(source), {
        source,
        target,
        ...(note ? { note } : {}),
        ...(category ? { category } : {}),
      });
    }
    const updatedAt =
      typeof parsed?.updatedAt === "string" && parsed.updatedAt ? parsed.updatedAt : undefined;
    return {
      glossary: {
        version: 1,
        entries: Array.from(entries.values()),
        ...(updatedAt ? { updatedAt } : {}),
      },
      exists: true,
    };
  } catch {
    return { glossary: { version: 1, entries: [] }, exists: false };
  }
}

export async function getBookGlossary(bookIdInput: string): Promise<{
  bookId: string;
  path: string;
  exists: boolean;
  version: 1;
  entries: GlossaryEntry[];
  count: number;
  updatedAt?: string;
}> {
  const bookId = validateBookId(String(bookIdInput || "").trim());
  const book = await readBookRecord(bookId);
  if (!book) throw new Error("Book not found");
  const { glossary, exists } = await readBookGlossary(bookId);
  return {
    bookId,
    path: `/library/${bookId}/glossary.json`,
    exists,
    version: 1,
    entries: glossary.entries,
    count: glossary.entries.length,
    ...(glossary.updatedAt ? { updatedAt: glossary.updatedAt } : {}),
  };
}

export interface GlossaryInputEntry {
  source?: unknown;
  target?: unknown;
  note?: unknown;
  category?: unknown;
  remove?: boolean;
}

export interface UpdateBookGlossaryInput {
  bookId: string;
  entries?: GlossaryInputEntry[];
  remove?: unknown[];
  replace?: boolean;
  /** Values from getBookGlossary for every touched term; null means a new term. */
  baseline?: Record<string, GlossaryEntry | null>;
}

export async function updateBookGlossary(input: UpdateBookGlossaryInput): Promise<{
  bookId: string;
  path: string;
  version: 1;
  entries: GlossaryEntry[];
  count: number;
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  replaced: boolean;
  updatedAt: string;
}> {
  const bookId = validateBookId(String(input.bookId || "").trim());
  if (input.entries !== undefined && !Array.isArray(input.entries)) {
    throw new Error("'entries' must be an array");
  }
  return withBookLock(bookId, async () => {
    if (cancelledBookIds.has(bookId)) throw new Error("Book was deleted");
    const book = await readBookRecord(bookId);
    if (!book) throw new Error("Book not found");

    const removals = new Set<string>();
    const rawEntries = Array.isArray(input.entries) ? input.entries : [];
    const removalsInput = Array.isArray(input.remove) ? input.remove : [];
    for (const item of removalsInput) {
      const source = String(item ?? "").trim();
      if (!source) throw new Error("'remove' entries must be non-empty source terms");
      removals.add(glossaryKey(source));
    }

    const upserts = new Map<string, GlossaryEntry>();
    for (let i = 0; i < rawEntries.length; i += 1) {
      const entry = rawEntries[i];
      const source = String(entry?.source ?? "").trim();
      if (!source) throw new Error(`entries[${i}].source is required and must be non-empty`);
      if (entry?.remove === true) {
        removals.add(glossaryKey(source));
        continue;
      }
      const target = String(entry?.target ?? "").trim();
      if (!target) {
        throw new Error(`entries[${i}].target is required and must be non-empty for "${source}"`);
      }
      const note = typeof entry?.note === "string" ? entry.note.trim() : "";
      const category = typeof entry?.category === "string" ? entry.category.trim() : "";
      upserts.set(glossaryKey(source), {
        source,
        target,
        ...(note ? { note } : {}),
        ...(category ? { category } : {}),
      });
    }

    const previous = (await readBookGlossary(bookId)).glossary.entries;
    const replaced = input.replace === true;
    const previousByKey = new Map(previous.map((entry) => [glossaryKey(entry.source), entry]));
    if (input.baseline !== undefined) {
      if (replaced || !input.baseline || typeof input.baseline !== "object" || Array.isArray(input.baseline)) {
        throw new Error("'baseline' must be a source-to-entry object and cannot be used with replace: true");
      }
      const baseline = new Map<string, GlossaryEntry | null>();
      for (const [source, entry] of Object.entries(input.baseline)) {
        const key = glossaryKey(source);
        if (!key || baseline.has(key) || (entry !== null && (
          typeof entry?.source !== "string" || glossaryKey(entry.source) !== key ||
          typeof entry.target !== "string" || !entry.target.trim() ||
          (entry.note !== undefined && typeof entry.note !== "string") ||
          (entry.category !== undefined && typeof entry.category !== "string")
        ))) {
          throw new Error("'baseline' entries must be original glossary entries or null, keyed by source");
        }
        baseline.set(key, entry === null ? null : {
          source: entry.source.trim(), target: entry.target.trim(),
          note: entry.note?.trim(), category: entry.category?.trim(),
        });
      }
      const conflicts: GlossaryConflict[] = [];
      for (const key of new Set([...removals, ...upserts.keys()])) {
        const original = baseline.get(key);
        if (original === undefined) throw new Error(`'baseline' is missing a value for "${key}"`);
        const current = previousByKey.get(key) ?? null;
        if (!sameGlossaryEntry(original, current)) {
          conflicts.push({ source: current?.source ?? original?.source ?? upserts.get(key)?.source ?? key, current });
        }
      }
      if (conflicts.length) {
        throw new EditConflict("Glossary terms changed since they were read. Review the conflicting terms before retrying.", { conflicts });
      }
    }
    const nextEntries = new Map<string, GlossaryEntry>();
    let added = 0;
    let updated = 0;
    let removed = 0;
    let unchanged = 0;

    if (replaced) {
      const nextKeys = new Set<string>();
      for (const entry of upserts.values()) {
        if (removals.has(glossaryKey(entry.source))) continue;
        const key = glossaryKey(entry.source);
        nextEntries.set(key, entry);
        nextKeys.add(key);
        const existing = previousByKey.get(key);
        if (!existing) {
          added += 1;
        } else if (sameGlossaryEntry(existing, entry)) {
          unchanged += 1;
        } else {
          updated += 1;
        }
      }
      for (const key of previousByKey.keys()) {
        if (!nextKeys.has(key)) removed += 1;
      }
    } else {
      for (const [key, entry] of previousByKey) nextEntries.set(key, entry);
      for (const key of removals) {
        if (nextEntries.delete(key)) removed += 1;
      }
      for (const [key, entry] of upserts) {
        const existing = nextEntries.get(key);
        if (!existing) {
          nextEntries.set(key, entry);
          added += 1;
          continue;
        }
        if (sameGlossaryEntry(existing, entry)) {
          unchanged += 1;
          continue;
        }
        nextEntries.set(key, entry);
        updated += 1;
      }
    }

    const entries = Array.from(nextEntries.values());
    const updatedAt = new Date().toISOString();
    await writeJson(glossaryPath(bookId), { version: 1, entries, updatedAt } satisfies BookGlossary);
    return {
      bookId,
      path: `/library/${bookId}/glossary.json`,
      version: 1,
      entries,
      count: entries.length,
      added,
      updated,
      removed,
      unchanged,
      replaced,
      updatedAt,
    };
  });
}

/* ------------------------------------------------------------------ */
/* PDF layout-preserving translation helpers                           */
/* ------------------------------------------------------------------ */

function pdfLayoutPath(bookId: string): string {
  return path.join(bookDir(bookId), "layout.json");
}

function pdfTranslationsPath(bookId: string): string {
  return path.join(bookDir(bookId), "pdf-translations.json");
}

function translatedPdfPath(bookId: string): string {
  return path.join(bookDir(bookId), "translated.pdf");
}

async function readPdfLayout(bookId: string): Promise<PdfLayout | null> {
  try {
    const raw = await fs.readFile(pdfLayoutPath(bookId), "utf8");
    const parsed = JSON.parse(raw) as PdfLayout;
    if (!parsed || !Array.isArray(parsed.pages)) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function readPdfTranslationStore(bookId: string): Promise<PdfTranslationStore> {
  try {
    const raw = await fs.readFile(pdfTranslationsPath(bookId), "utf8");
    const parsed = JSON.parse(raw) as PdfTranslationStore;
    if (parsed && parsed.blocks && typeof parsed.blocks === "object") {
      return {
        version: 1,
        blocks: parsed.blocks,
        ...(parsed.updatedAt ? { updatedAt: parsed.updatedAt } : {}),
      };
    }
  } catch {
    // Missing or corrupt store: start fresh.
  }
  return emptyPdfTranslationStore();
}

function joinTranslatedLines(lines: string[]): string {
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

/**
 * Parse a translated Markdown chapter into heading/paragraph blocks in order,
 * ignoring image placeholders (which are not drawn into the PDF layout).
 */
export function parseTranslatedMarkdownBlocks(
  markdown: string,
): Array<{ kind: "heading" | "paragraph"; text: string }> {
  const blocks: Array<{ kind: "heading" | "paragraph"; text: string }> = [];
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let paragraph: string[] = [];
  const flush = () => {
    const text = joinTranslatedLines(paragraph);
    if (text) blocks.push({ kind: "paragraph", text });
    paragraph = [];
  };
  for (const raw of lines) {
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
      blocks.push({ kind: "heading", text: heading[2].trim() });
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

export function applyTranslatedBlocksToStore(
  store: PdfTranslationStore,
  entries: PdfLayoutChapterBlock[],
  translatedBlocks: Array<{ text: string }>,
): number {
  if (entries.length === 0 || translatedBlocks.length === 0) return 0;
  const texts: string[] = [];
  if (entries.length === 1) {
    texts.push(translatedBlocks.map((block) => block.text).join("\n"));
  } else if (translatedBlocks.length === entries.length) {
    for (const block of translatedBlocks) texts.push(block.text);
  } else if (translatedBlocks.length > entries.length) {
    for (let i = 0; i < entries.length - 1; i += 1) {
      texts.push(translatedBlocks[i]?.text ?? "");
    }
    texts.push(
      translatedBlocks
        .slice(entries.length - 1)
        .map((block) => block.text)
        .join("\n"),
    );
  } else {
    for (let i = 0; i < entries.length; i += 1) {
      texts.push(translatedBlocks[i]?.text ?? "");
    }
  }

  let updated = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const text = texts[i]?.trim();
    if (!text) continue;
    const existing = store.blocks[entry.blockId] ?? {};
    if (entry.parts > 1) {
      const parts = { ...(existing.parts ?? {}) };
      parts[String(entry.part)] = text;
      store.blocks[entry.blockId] = { ...existing, parts };
    } else {
      store.blocks[entry.blockId] = { ...existing, text };
    }
    updated += 1;
  }
  return updated;
}

async function syncPdfTranslationsFromChapter(
  book: BookRecord,
  chapter: ChapterRecord,
  markdown: string,
): Promise<{ updated: number; store: PdfTranslationStore }> {
  const layout = await readPdfLayout(book.id);
  const store = await readPdfTranslationStore(book.id);
  if (!layout) return { updated: 0, store };
  const entries = layout.chapters?.[chapter.id] ?? [];
  const blocks = parseTranslatedMarkdownBlocks(markdown);
  const updated = applyTranslatedBlocksToStore(store, entries, blocks);
  if (updated > 0) {
    store.updatedAt = new Date().toISOString();
    await writeJson(pdfTranslationsPath(book.id), store);
  }
  return { updated, store };
}

async function syncAllPdfTranslationsFromChapters(
  book: BookRecord,
): Promise<PdfTranslationStore> {
  const layout = await readPdfLayout(book.id);
  let store = await readPdfTranslationStore(book.id);
  if (!layout) return store;
  if (Object.keys(store.blocks).length > 0) return store;
  for (const chapter of book.chapters) {
    if (chapter.status !== "done") continue;
    const markdown = await fs
      .readFile(path.join(bookDir(book.id), chapter.file), "utf8")
      .catch(() => "");
    if (!markdown) continue;
    const entries = layout.chapters?.[chapter.id] ?? [];
    const blocks = parseTranslatedMarkdownBlocks(markdown);
    applyTranslatedBlocksToStore(store, entries, blocks);
  }
  if (Object.keys(store.blocks).length > 0) {
    store.updatedAt = new Date().toISOString();
    await writeJson(pdfTranslationsPath(book.id), store);
  }
  return store;
}

async function rebuildTranslatedPdf(
  book: BookRecord,
  store: PdfTranslationStore,
): Promise<{ ok: boolean; error?: string; warnings?: string[] }> {
  if (book.sourceType !== "pdf") return { ok: true };
  const layout = await readPdfLayout(book.id);
  if (!layout) {
    book.pdfBuildError = "缺少 PDF 版式数据（layout.json）";
    return { ok: false, error: book.pdfBuildError };
  }
  const translations = flattenPdfTranslations(store);
  if (Object.keys(translations).length === 0) {
    await fs.rm(translatedPdfPath(book.id), { force: true }).catch(() => undefined);
    delete book.translatedPdfFile;
    delete book.translatedPdfUpdatedAt;
    delete book.pdfBuildError;
    return { ok: false, error: "尚无已保存的 PDF 译文" };
  }
  const upload = await resolveUpload(book.uploadId);
  if (!upload) {
    book.pdfBuildError = "找不到原始 PDF 上传文件";
    return { ok: false, error: book.pdfBuildError };
  }
  const result = await buildTranslatedPdf({
    originalPdfPath: uploadFilePath(upload),
    layout,
    translations,
    outputPath: translatedPdfPath(book.id),
  });
  if (result.ok) {
    book.translatedPdfFile = "translated.pdf";
    book.translatedPdfUpdatedAt = new Date().toISOString();
    delete book.pdfBuildError;
  } else {
    book.pdfBuildError = result.error ?? "生成版式译文 PDF 失败";
  }
  return { ok: result.ok, error: result.error, warnings: result.warnings };
}

/* ------------------------------------------------------------------ */
/* Translation (model-driven via MCP + webhook)                        */
/* ------------------------------------------------------------------ */

const TRANSLATION_BATCH_SIZE = Math.max(
  1,
  Number(process.env.LIBREGET_TRANSLATION_BATCH_SIZE) || 4,
);

function sourceMarkdownFromDoc(doc: ExtractedDocument): string {
  const lines: string[] = [];
  for (const block of doc.blocks) {
    if (block.kind === "image") {
      const alt = (block.imageAlt || "图片").replace(/[\[\]\r\n]/g, " ").trim() || "图片";
      if (block.imageId) {
        lines.push(`![${alt}](../images/${block.imageId})`);
      } else {
        lines.push(`> [图片占位] ${alt}`);
      }
      lines.push("");
      continue;
    }
    const text = block.text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    const level = block.level && block.level >= 1 && block.level <= 4 ? block.level : 2;
    if (block.kind === "heading") {
      lines.push(`${"#".repeat(level)} ${text}`);
    } else {
      lines.push(text);
    }
    lines.push("");
  }
  return lines.join("\n").trim() + "\n";
}

function imageRefsInMarkdown(markdown: string): string[] {
  const refs: string[] = [];
  for (const match of markdown.matchAll(/!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const ref = match[1]?.trim();
    if (ref) refs.push(ref);
  }
  return refs;
}

function imageRefKey(ref: string): string {
  return ref.split(/[?#]/)[0].split("/").pop() || ref;
}

function missingImageRefs(sourceRefs: string[], translatedRefs: string[]): string[] {
  const remaining = new Map<string, number>();
  for (const ref of translatedRefs) {
    const key = imageRefKey(ref);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  return sourceRefs.filter((ref) => {
    const key = imageRefKey(ref);
    const count = remaining.get(key) ?? 0;
    if (count === 0) return true;
    remaining.set(key, count - 1);
    return false;
  });
}

function ensureImagePlaceholders(source: string, translated: string): string {
  const sourceRefs = imageRefsInMarkdown(source);
  if (sourceRefs.length === 0) return translated;
  const missing = missingImageRefs(sourceRefs, imageRefsInMarkdown(translated));
  if (missing.length === 0) return translated;
  const suffix = missing.map((ref) => `![图片](${ref})`).join("\n\n");
  return `${translated.replace(/\s+$/, "")}\n\n${suffix}\n`;
}

function hasChinese(text: string): boolean {
  return /[\u3400-\u9fff]/.test(text);
}

function pendingChapterIndexes(book: BookRecord): number[] {
  return book.chapters
    .filter(
      (chapter) =>
        (chapter.status ?? (book.status === "done" ? "done" : "pending")) !== "done",
    )
    .map((chapter) => chapter.index);
}

function pickBatch(book: BookRecord): number[] {
  return pendingChapterIndexes(book).slice(0, TRANSLATION_BATCH_SIZE);
}

function authorForDisplay(book: BookRecord): string | undefined {
  const zh = (book.authorZh ?? "").trim();
  if (zh) return zh;
  const original = (book.author ?? "").trim();
  return original || undefined;
}

function authorNeedsTranslation(book: BookRecord): boolean {
  const original = (book.author ?? "").trim();
  if (!original || hasChinese(original)) return false;
  const zh = (book.authorZh ?? "").trim();
  return !(zh && hasChinese(zh));
}

async function writeTocAndReadme(book: BookRecord, targetDir = bookDir(book.id)): Promise<void> {
  const tocLines = book.chapters.map(
    (chapter) =>
      `${chapter.index}. [${chapter.title}](chapters/${chapter.id}.md) · ${chapter.charCount.toLocaleString()} 字`,
  );
  const displayAuthor = authorForDisplay(book);
  const authorLine = book.authorZh
    ? `${book.authorZh}${book.author && book.author !== book.authorZh ? `（${book.author}）` : ""}`
    : (book.author ?? "未知");
  await fs.writeFile(
    path.join(targetDir, "toc.md"),
    `# ${book.titleZh}\n\n> ${book.title}${displayAuthor ? ` · ${displayAuthor}` : ""}\n\n共 ${book.chapters.length} 个章节，约 ${book.chapters.reduce((sum, c) => sum + c.charCount, 0).toLocaleString()} 字。\n\n## 目录\n\n${tocLines.join("\n")}\n`,
    "utf8",
  );
  await fs.writeFile(
    path.join(targetDir, "README.md"),
    `# ${book.titleZh}\n\n- 原书名：${book.title}\n- 作者：${authorLine}\n- 原文语言：${book.sourceLang ?? "未知"}\n- 翻译语言：简体中文\n- 翻译方式：大模型经 MCP 翻译\n- 上传文件：${book.sourceName}\n- 上传 ID：${book.uploadId}\n- 章节数：${book.chapters.length}\n${book.translatedPdfFile ? `- 版式译文 PDF：${book.translatedPdfFile}\n` : ""}${book.pdfLayout && book.pdfBuildError ? `- 版式 PDF 状态：生成失败（${book.pdfBuildError}）\n` : ""}- 生成时间：${new Date().toISOString()}\n\n入口文件：\`目录.md\` 或 \`chapters/\` 目录。\n`,
    "utf8",
  );
}

function batchChapterPayload(
  book: BookRecord,
  batch: number[],
): Array<{ index: number; id: string; title: string; sourcePath: string }> {
  return batch
    .map((index) => {
      const chapter = book.chapters.find((c) => c.index === index);
      if (!chapter) return null;
      return {
        index: chapter.index,
        id: chapter.id,
        title: chapter.sourceTitle || chapter.title,
        sourcePath: `/library/${book.id}/source/${chapter.id}.md`,
      };
    })
    .filter(
      (item): item is { index: number; id: string; title: string; sourcePath: string } =>
        item !== null,
    );
}

type IllustrationDecision = "undecided" | "accepted" | "declined";

function illustrationDecisionPath(bookId: string): string {
  return path.join(bookDir(bookId), "illustration-choice.json");
}

async function readIllustrationDecision(bookId: string): Promise<IllustrationDecision> {
  try {
    const record = JSON.parse(await fs.readFile(illustrationDecisionPath(bookId), "utf8"));
    const decision = record?.decision;
    if (decision === "accepted" || decision === "declined") return decision;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  return "undecided";
}

function illustrationTranslationScope(
  bookId: string,
  decision: IllustrationDecision,
  pendingCount: number,
) {
  const decisionRequired = pendingCount > 0 && decision === "undecided";
  const shouldProcess = pendingCount > 0 && decision === "accepted";
  const question = decisionRequired
    ? {
        text: `这本书有 ${pendingCount} 张待处理插图。要一并处理插图吗？（是：翻译图中的外文；否：只翻译正文和书籍信息，保留原图。）`,
        tool: "get_translation_job",
        choices: [
          { label: "是", arguments: { bookId, process_illustrations: true } },
          { label: "否", arguments: { bookId, process_illustrations: false } },
        ],
      }
    : undefined;
  const instructions = [
    "无论插图选择如何，正文、书名、作者和目录翻译可独立进行，译文始终保留所有图片占位符和原路径。",
    ...(question
      ? [
          `由主 Agent 询问用户：“${question.text}” 若用户已明确给出偏好，直接记录，无需再问。通过 get_translation_job 或 plan_translation 的 process_illustrations 参数记录答复：是为 true，否为 false。`,
          "在记录同意前，不要领取插图、将插图交给模型处理、提交重建图或把插图标为跳过。无法询问用户时，保留未决定状态并报告仍有待处理插图。",
        ]
      : []),
    ...(decision === "declined"
      ? ["用户选择仅翻译正文和书籍信息。保留图片原样，不领取、不重建、不标记为跳过；如用户日后同意，传 process_illustrations: true 继续处理待处理插图。"]
      : []),
    ...(shouldProcess
      ? ["用户已同意处理插图。由主 Agent 安排现有多模态插图工作流，不使用 OCR；处理完毕后检查 illustrations.pendingCount 为 0。"]
      : []),
  ].join(" ");
  return {
    decision,
    decisionRequired,
    shouldProcess,
    pendingCount,
    ...(question ? { question } : {}),
    instructions,
  };
}

function translationInstructions(illustrations: ReturnType<typeof illustrationTranslationScope>): string {
  return [
    "Translate every chapter title, the book title and the author name(s) into Simplified Chinese. Pass the Chinese chapter title as 'title' to save_translation_chapter and update titleZh, authorZh and chapter titles with update_translation_titles.",
    "Call get_glossary before translating and follow the shared terminology. Save newly discovered names and terms with update_glossary so text workers share them.",
    "Preserve every image placeholder such as ![caption](../images/img-0001.jpg) with its path unchanged.",
    illustrations.instructions,
    "For books with many chapters, use plan_translation to dispatch parallel sub-agents; each translates only its assigned chapters over MCP and never processes illustrations. The coordinating agent manages metadata, illustration choice and verify_translation.",
    "For long job lists, page through chapters with offset/limit, images with image_offset/image_limit, and PDF pages with page_offset/page_limit; follow the respective pagination.nextOffset.",
    "Read long chapters in chunks with read_virtual_file (offset/max_chars, follow nextOffset until null). Save very long chapters with save_translation_chapter_chunk (chunk_index/total_chunks) instead of one huge save_translation_chapter call.",
    "For PDF books, preserve paragraph/heading count and order so translations map back onto layout blocks. For per-block control, use save_pdf_page_translation with block IDs from get_translation_job.pdf.pages or /library/<bookId>/layout.json.",
  ].join(" ");
}

function buildTranslationPrompt(
  book: BookRecord,
  imageCount: number,
  illustrations: ReturnType<typeof illustrationTranslationScope>,
  glossary: GlossaryEntry[] = [],
): string {
  const glossaryPreview = glossary
    .slice(0, 60)
    .map((entry) => `${entry.source}=${entry.target}`)
    .join("；");
  const lines = [
    `你是专业图书译者。请把《${book.title}》的正文和书籍信息完整翻译为简体中文。`,
    `- bookId：${book.id}`,
    `- 原文语言：${book.sourceLang || "未知"}${book.author ? `；作者：${book.author}` : ""}`,
    `- 章节数：${book.chapters.length}${imageCount > 0 ? `；插图数：${imageCount}（待处理 ${illustrations.pendingCount}）` : ""}`,
    `- 原文路径：/library/${book.id}/source/{四位章节号}.md`,
    `- 译文保存路径：/library/${book.id}/chapters/{四位章节号}.md`,
    `- 术语表：/library/${book.id}/glossary.json（当前 ${glossary.length} 条，调用 get_glossary 查看全部）`,
    ...(illustrations.shouldProcess ? [`- 插图路径：/library/${book.id}/images/{文件名}`] : []),
    ...(book.sourceType === "pdf"
      ? [
          `- 版式数据：/library/${book.id}/layout.json（PDF 文本块坐标，blockId 形如 p1-b0）`,
          `- 版式译文 PDF：保存章节后自动生成 /library/${book.id}/translated.pdf（保留原页面、图片、图表与分页）`,
        ]
      : []),
    "",
    illustrations.instructions,
    "",
    "处理要求：",
  ];
  let step = 1;
  lines.push(
    `${step++}. 逐章完整翻译为自然流畅的简体中文，不漏译、不概括、不添加原文没有的内容；保留 Markdown 标题、段落、列表、引用、表格等结构。读取原文用 read_virtual_file，若返回 hasMore/nextOffset，用 offset 继续读取直到 nextOffset 为 null，避免只翻译截断后的片段。`,
  );
  lines.push(
    `${step++}. 并行翻译：章节较多时（例如超过 6 章或总字数超过 6 万），先调用 plan_translation 获取分段建议（parts），每个分段派一个子 Agent。子 Agent 只通过 read_virtual_file 和 save_translation_chapter 翻译自己负责的章节，不处理插图；由主 Agent 负责书名/作者/目录标题、插图选择与 verify_translation。服务端按书籍加锁串行保存；PDF 书籍在 LIBREGET_DEFER_PDF_REBUILD=true 时全部保存完成后调用 rebuild_translated_pdf 统一重建。`,
  );
  lines.push(
    `${step++}. 术语表：翻译前调用 get_glossary 获取本书共享术语表，并严格遵循其中人名、地名与专有名词的译名（并行子 Agent 共享同一术语表）。${glossary.length > 0 ? `当前已有 ${glossary.length} 条${glossaryPreview ? `：${glossaryPreview}${glossary.length > 60 ? "…（其余见 get_glossary）" : ""}` : ""}。` : "当前为空。"}翻译中发现重要人名、地名、术语时，调用 update_glossary 增量添加 { source, target, category?, note? }，供其他并行子 Agent 复用；不要随意改写或删除已有约定译名。`,
  );
  lines.push(
    `${step++}. 保留图片占位：原文中的 \`![说明](../images/xxx.jpg)\` 行必须保留在译文中，可翻译说明文字，但图片路径 \`../images/xxx.jpg\` 不得修改、删除或编造；没有图片的章节不要新增图片。`,
  );
  if (illustrations.shouldProcess) {
    lines.push(
      `${step++}. 翻译并重建插图文字：不要使用 OCR 工具。先用 claim_book_images 领取待处理图片（带租约，不标记完成；可用 worker 标识插图处理者，lease_seconds 控制租约），再逐张调用 get_book_image（original: true 可查看原图备份；或 read_virtual_file 读取 /library/<bookId>/images/<name>）把图片直接交给多模态模型查看，识别图中所有外文文字并翻译为简体中文，重建图片时保持原图版式、配色、字体风格、图表结构、插画与装饰元素，只把外文文字替换为中文（数字、PART 01 等保留）。用图像编辑/生成工具重建后调用 save_book_image 或批量 save_book_images 提交 image_base64 / svg；截图、对话框、界面等难以重建的图片使用图注模式（mode: "caption" + caption_zh 或 caption），服务器保留原图并在下方绘制中文图注栏；没有外文文字或已是中文的图片传 mark_skipped: true（或 mode: "skip"）。批量提交逐项返回成功/失败，失败项不会被标记完成；未完成可 release_book_images，租约过期后可重新领取，误改可用 restore_book_images 从 images/original/ 回滚，进度与健康检查用 get_image_workflow / audit_book_images。`,
    );
  }
  if (book.sourceType === "pdf") {
    lines.push(
      `${step++}. PDF 版式回填：保持原文的段落/标题数量与顺序（不要把多个段落合并成一段，也不要把一段拆成多段），系统会按段落自动映射回原 PDF 文本块并重建 translated.pdf；如需逐块精确控制，可调用 save_pdf_page_translation 传入 { bookId, page?, blocks: [{ blockId, text }] }（blockId 见 get_translation_job 的 pdf.pages 或 /library/<bookId>/layout.json）。`,
    );
  }
  lines.push(
    `${step++}. 翻译书名、作者与目录：调用 save_translation_chapter 时必须传入该章的简体中文标题 \`title\`；全书章节保存后调用 update_translation_titles，传入中文书名 \`titleZh\`、中文作者名 \`authorZh\` 与全部章节中文标题 \`titles\`，确保 toc.md、README.md、界面书卡、作者和目录全部为中文（外文作者名请按通行译名翻译为简体中文）。`,
  );
  lines.push(
    `${step++}. 通过 MCP 工具 save_translation_chapter 逐章保存译文（传 bookId、chapter、title、content）；仅当单章极长、一次提交载荷过大时，改用 save_translation_chapter_chunk 分块保存：按 chunk_index（从 0 开始）顺序提交 content 与 total_chunks（首块需带 title），最后一块到齐后服务端会用相同逻辑合并保存，重发同一块会覆盖，reset:true + chunk_index:0 可重新开始；普通章节不要分块。完成后调用 get_translation_job 检查 pendingChapters 为空、tocTranslationRequired 为 false${illustrations.shouldProcess ? "、illustrations.pendingCount 为 0" : ""}${book.sourceType === "pdf" ? "、translatedPdfFile 已生成" : ""}。`,
    `${step++}. 避免覆盖其他编辑者的修改：开始编辑前调用 get_translation_chapter，保存时将读到的 currentRevision 作为 expectedRevision；分块保存时每块使用同一 expectedRevision，后续分块带上首块返回的 editId。更新术语表时为每个修改的词条提供 get_glossary 读到的 baseline（新增词条为 null）。若返回 edit_conflict，先查看当前版本并协调修改，再重试。`,
  );
  lines.push(
    `${step++}. 书名原文：${book.title}${book.titleZh && book.titleZh !== book.title ? `；当前中文书名：${book.titleZh}` : ""}${book.author ? `；作者原文：${book.author}${book.authorZh ? `；当前中文作者：${book.authorZh}` : ""}` : ""}。`,
  );
  return lines.join("\n");
}

async function translationRequestPayload(
  book: BookRecord,
  batch: number[],
  imageCount = 0,
  pendingImageCount = imageCount,
): Promise<Record<string, unknown>> {
  const { glossary } = await readBookGlossary(book.id);
  const decision = await readIllustrationDecision(book.id);
  const illustrations = illustrationTranslationScope(book.id, decision, pendingImageCount);
  return {
    bookId: book.id,
    uploadId: book.uploadId,
    title: book.title,
    titleZh: book.titleZh,
    author: book.author,
    authorZh: book.authorZh,
    sourceType: book.sourceType ?? "epub",
    pdfLayout: Boolean(book.pdfLayout),
    pdfPageCount: book.pdfPageCount,
    translatedPdfFile: book.translatedPdfFile,
    pdfBuildError: book.pdfBuildError,
    totalChapters: book.chapters.length,
    translatedChapters: book.chapters.filter((c) => c.status === "done").length,
    pendingCount: pendingChapterIndexes(book).length,
    imageCount,
    pendingImageCount,
    illustrations,
    batch,
    batchChapters: batchChapterPayload(book, batch),
    sourceDir: `/library/${book.id}/source`,
    tocPath: `/library/${book.id}/toc.md`,
    glossaryPath: `/library/${book.id}/glossary.json`,
    glossaryCount: glossary.entries.length,
    glossaryEntries: glossary.entries,
    mcpEndpoint: "/api/mcp",
    localMcpEndpoint: "http://127.0.0.1:4321/api/mcp",
    tocTranslationRequired: true,
    instructions: translationInstructions(illustrations),
    prompt: buildTranslationPrompt(book, imageCount, illustrations, glossary.entries),
  };
}

/**
 * Whether batch webhook notifications should be sent automatically.
 * Webhook dispatch is opt-in: it only runs when a webhook is configured
 * (`LIBREGET_NOTIFY_WEBHOOK`) and not disabled with
 * `LIBREGET_WEBHOOK_BATCHES=false`. Without a webhook, translation is driven
 * directly over MCP (a model reads the job/source and saves chapters).
 */
function autoDispatchBatches(): boolean {
  const flag = process.env.LIBREGET_WEBHOOK_BATCHES?.trim().toLowerCase();
  if (flag === "false") return false;
  if (flag === "true") return true;
  return isWebhookConfigured();
}

async function notifyTranslationBatch(
  book: BookRecord,
  batch: number[],
): Promise<boolean> {
  if (batch.length === 0 || !autoDispatchBatches()) return true;
  const images = await collectBookImages(book);
  const pendingImageCount = images.filter((image) => !image.translated && !image.skipped).length;
  return notifyWebhook(
    "book.translate_requested",
    await translationRequestPayload(book, batch, images.length, pendingImageCount),
  );
}

async function markTranslationNotifyError(
  book: BookRecord,
  message: string,
): Promise<BookRecord> {
  book.status = "error";
  book.message = message;
  book.updatedAt = new Date().toISOString();
  await writeJson(path.join(bookDir(book.id), "book.json"), book);
  return book;
}

export interface SaveTranslationChapterInput {
  bookId: string;
  chapter: number | string;
  title?: string;
  content: string;
  expectedRevision?: string;
}

function resolveBookChapter(book: BookRecord, rawInput: number | string): ChapterRecord {
  const rawChapter = String(rawInput ?? "").trim();
  if (!rawChapter) throw new Error("'chapter' is required");
  const numeric = Number(rawChapter);
  const chapter = Number.isFinite(numeric)
    ? book.chapters.find(
        (c) => c.index === numeric || c.id === rawChapter.padStart(4, "0"),
      )
    : book.chapters.find((c) => c.id === rawChapter);
  if (!chapter) throw new Error(`Chapter not found: ${rawChapter}`);
  return chapter;
}

export const CHAPTER_HISTORY_LIMIT = 10;

export interface ChapterVersion {
  revision: string;
  title: string;
  content: string | null;
}

export interface ChapterHistoryEntry {
  revision: string;
  title: string;
  archivedAt: string;
}

interface ArchivedChapter extends ChapterHistoryEntry {
  content: string;
}

function chapterRevision(bookId: string, chapter: ChapterRecord, content: string | null): string {
  // The seed changes on every edit (including rollback). Include the actual
  // title and Markdown so legacy and partially completed writes are detectable.
  return createHash("sha256").update(JSON.stringify([
    bookId, chapter.id, chapter.revisionSeed, chapter.title, chapter.status, content,
  ])).digest("hex");
}

async function readChapterVersion(bookId: string, chapter: ChapterRecord): Promise<ChapterVersion> {
  const content = await fs.readFile(path.join(bookDir(bookId), chapter.file), "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return { revision: chapterRevision(bookId, chapter, content), title: chapter.title, content };
}

function chapterHistoryPath(bookId: string, chapterId: string): string {
  return path.join(bookDir(bookId), "chapter-history", `${encodeURIComponent(chapterId)}.json`);
}

async function readChapterHistory(bookId: string, chapterId: string, currentRevision: string): Promise<ArchivedChapter[]> {
  const raw = await fs.readFile(chapterHistoryPath(bookId, chapterId), "utf8").catch((error) => {
    if (error.code === "ENOENT") return "[]";
    throw error;
  });
  const versions = JSON.parse(raw) as ArchivedChapter[];
  // A snapshot is written before the replacement; a failed replacement can
  // leave the still-current version here. Do not present it as history.
  return versions.filter((version) => version.revision !== currentRevision).slice(0, CHAPTER_HISTORY_LIMIT);
}

async function archiveChapter(bookId: string, chapterId: string, current: ChapterVersion): Promise<void> {
  if (!current.content?.trim()) return;
  const history = await readChapterHistory(bookId, chapterId, current.revision);
  const snapshot = { ...current, content: current.content, archivedAt: new Date().toISOString() };
  // Keep an extra slot on disk so an interrupted replacement doesn't reduce
  // the number of previously available versions.
  await writeJson(chapterHistoryPath(bookId, chapterId), [snapshot, ...history]);
}

function checkChapterRevision(current: ChapterVersion, expectedRevision?: string): void {
  if (expectedRevision === undefined) return;
  if (typeof expectedRevision !== "string" || !expectedRevision.trim()) {
    throw new Error("'expectedRevision' must be a non-empty string");
  }
  if (expectedRevision !== current.revision) {
    throw new EditConflict("Chapter changed since it was read. Read the current version and review the changes before retrying.", {
      currentRevision: current.revision,
    });
  }
}

export async function getTranslationChapter(bookIdInput: string, chapterInput: number | string, revision?: string) {
  const bookId = validateBookId(bookIdInput);
  return withBookLock(bookId, async () => {
    const book = await readBookRecord(bookId);
    if (!book) throw new Error("Book not found");
    const chapter = resolveBookChapter(book, chapterInput);
    const current = await readChapterVersion(bookId, chapter);
    const versions = await readChapterHistory(bookId, chapter.id, current.revision);
    const version = revision === undefined || revision === current.revision
      ? current
      : versions.find((item) => item.revision === revision);
    if (!version) throw new Error("Chapter revision not found");
    return {
      bookId,
      chapterId: chapter.id,
      currentRevision: current.revision,
      version,
      history: versions.map(({ revision, title, archivedAt }): ChapterHistoryEntry => ({ revision, title, archivedAt })),
    };
  });
}

export async function rollbackTranslationChapter(input: {
  bookId: string;
  chapter: number | string;
  revision: string;
  expectedRevision: string;
}) {
  const bookId = validateBookId(input.bookId);
  if (typeof input.expectedRevision !== "string" || !input.expectedRevision.trim()) {
    throw new Error("'expectedRevision' must be a non-empty string");
  }
  return withBookLock(bookId, async () => {
    const book = await readBookRecord(bookId);
    if (!book) throw new Error("Book not found");
    const chapter = resolveBookChapter(book, input.chapter);
    const current = await readChapterVersion(bookId, chapter);
    checkChapterRevision(current, input.expectedRevision);
    const versions = await readChapterHistory(bookId, chapter.id, current.revision);
    const version = versions.find((item) => item.revision === input.revision);
    if (!version) throw new Error("Chapter revision not found");
    return saveTranslationChapterUnlocked({ ...input, title: version.title, content: version.content }, bookId, true);
  });
}

function partialChapterPath(bookId: string, chapterId: string): string {
  return path.join(bookDir(bookId), "partials", `${chapterId}.json`);
}

interface PartialChapterState {
  version: 1;
  chapterId: string;
  title?: string;
  totalChunks: number;
  chunks: Record<string, string>;
  updatedAt: string;
  expectedRevision?: string;
  editId?: string;
}

async function readPartialChapterState(
  bookId: string,
  chapterId: string,
): Promise<PartialChapterState | null> {
  try {
    const raw = await fs.readFile(partialChapterPath(bookId, chapterId), "utf8");
    const parsed = JSON.parse(raw) as Partial<PartialChapterState>;
    const totalChunks = Number(parsed?.totalChunks);
    if (
      !Number.isInteger(totalChunks) ||
      totalChunks < 1 ||
      !parsed?.chunks ||
      typeof parsed.chunks !== "object"
    ) {
      return null;
    }
    const chunks: Record<string, string> = {};
    for (let i = 0; i < totalChunks; i += 1) {
      const value = (parsed.chunks as Record<string, unknown>)[String(i)];
      if (typeof value === "string") chunks[String(i)] = value;
    }
    return {
      version: 1,
      chapterId,
      title: typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : undefined,
      totalChunks,
      chunks,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
      expectedRevision: parsed.expectedRevision,
      editId: parsed.editId,
    };
  } catch {
    return null;
  }
}

interface SaveTranslationChapterResult {
  book: BookRecord;
  chapter: ChapterRecord;
  revision: string;
  nextBatch: number[];
}

export async function saveTranslationChapter(
  input: SaveTranslationChapterInput,
): Promise<SaveTranslationChapterResult> {
  const bookId = validateBookId(String(input.bookId || "").trim());
  return withBookLock(bookId, () => saveTranslationChapterUnlocked(input, bookId));
}

async function saveTranslationChapterUnlocked(
  input: SaveTranslationChapterInput,
  bookId: string,
  restoring = false,
): Promise<SaveTranslationChapterResult> {
  if (cancelledBookIds.has(bookId)) throw new Error("Book was deleted");
  const book = await readBookRecord(bookId);
  if (!book) throw new Error("Book not found");

  const chapter = resolveBookChapter(book, input.chapter);
  const current = await readChapterVersion(bookId, chapter);
  checkChapterRevision(current, input.expectedRevision);

  const content = String(input.content ?? "").trim();
  if (!content) throw new Error("'content' is required");
  const providedTitle = String(input.title ?? "").trim();
  const firstHeading = /^#\s+(.+)$/m.exec(content)?.[1]?.trim();
  const title = providedTitle || firstHeading || chapter.title;

  const targetDir = bookDir(bookId);
  let finalContent = content;
  try {
    const sourceContent = await fs.readFile(
      path.join(targetDir, chapter.sourceFile || `source/${chapter.id}.md`),
      "utf8",
    );
    finalContent = ensureImagePlaceholders(sourceContent, content);
  } catch {
    // Source file may be missing for legacy books; keep the translation as-is.
  }
  const markdown = finalContent.endsWith("\n") ? finalContent : `${finalContent}\n`;
  const wasTranslated = chapter.status === "done";
  const changed = !wasTranslated || current.title !== title || current.content !== markdown;
  if (changed || restoring) {
    await archiveChapter(bookId, chapter.id, current);
    chapter.revisionSeed = randomUUID();
  }
  if (current.content !== markdown) await writeAtomic(path.join(targetDir, chapter.file), markdown);
  chapter.title = title;
  chapter.status = "done";
  chapter.charCount = finalContent
    .replace(/[#>*`\-\[\]()!]/g, "")
    .replace(/\s+/g, "").length;
  const revision = chapterRevision(bookId, chapter, markdown);

  book.translatedDocuments = book.chapters.filter((c) => c.status === "done").length;
  const total = book.chapters.length || 1;
  const pending = pendingChapterIndexes(book);
  book.updatedAt = new Date().toISOString();

  if (book.sourceType === "pdf") {
    try {
      const { updated, store } = await syncPdfTranslationsFromChapter(
        book,
        chapter,
        finalContent,
      );
      const deferRebuild = process.env.LIBREGET_DEFER_PDF_REBUILD === "true";
      if (!deferRebuild && (updated > 0 || Object.keys(store.blocks).length > 0)) {
        await rebuildTranslatedPdf(book, store);
      }
    } catch (error) {
      book.pdfBuildError = error instanceof Error ? error.message : String(error);
      console.error("[pdf] rebuild translated pdf failed", error);
    }
  }

  if (pending.length === 0) {
    if (book.sourceType === "pdf" && process.env.LIBREGET_DEFER_PDF_REBUILD === "true") {
      try {
        const store = await readPdfTranslationStore(book.id);
        if (Object.keys(store.blocks).length > 0) {
          await rebuildTranslatedPdf(book, store);
        }
      } catch (error) {
        book.pdfBuildError = error instanceof Error ? error.message : String(error);
        console.error("[pdf] final rebuild translated pdf failed", error);
      }
    }
    book.status = "done";
    book.progress = 100;
    book.message = "翻译完成";
    book.currentBatch = [];
    await writeTocAndReadme(book);
    await writeJson(path.join(targetDir, "book.json"), book);
    await fs.rm(partialChapterPath(bookId, chapter.id), { force: true }).catch(() => undefined);
    await notifyWebhook("book.translated", {
      bookId: book.id,
      uploadId: book.uploadId,
      title: book.title,
      titleZh: book.titleZh,
      author: book.author,
      authorZh: book.authorZh,
      sourceType: book.sourceType ?? "epub",
      chapters: book.chapters.length,
      totalDocuments: book.totalDocuments,
      charCount: book.chapters.reduce((sum, c) => sum + c.charCount, 0),
      libraryPath: `/library/${book.id}`,
      tocPath: `/library/${book.id}/toc.md`,
      ...(book.translatedPdfFile
        ? { translatedPdfPath: `/library/${book.id}/${book.translatedPdfFile}` }
        : {}),
      mcpEndpoint: "/api/mcp",
      translationMode: "model",
    }).catch((error) => console.error("[webhook] book.translated", error));
    return { book, chapter, revision, nextBatch: [] };
  }

  book.status = "translating";
  book.progress = Math.min(94, Math.round((book.translatedDocuments / total) * 94));
  book.message = `大模型翻译中 ${book.translatedDocuments}/${book.chapters.length} 个章节…`;
  const dispatchBatches = autoDispatchBatches();

  let nextBatch: number[] = [];
  const active = book.currentBatch ?? [];
  const activeDone =
    active.length > 0 &&
    active.every((idx) => book.chapters.find((c) => c.index === idx)?.status === "done");
  if (activeDone || active.length === 0) {
    nextBatch = pickBatch(book);
    book.currentBatch = nextBatch;
  }
  if (wasTranslated && changed) await writeTocAndReadme(book);
  await writeJson(path.join(targetDir, "book.json"), book);
  await fs.rm(partialChapterPath(bookId, chapter.id), { force: true }).catch(() => undefined);

  if (nextBatch.length > 0 && dispatchBatches) {
    const notified = await notifyTranslationBatch(book, nextBatch).catch((error) => {
      console.error("[webhook] book.translate_requested", error);
      return false;
    });
    if (!notified) {
      await markTranslationNotifyError(
        book,
        isWebhookConfigured()
          ? "通知大模型继续翻译失败，请检查 Webhook 后重试"
          : "未配置翻译 Webhook（LIBREGET_NOTIFY_WEBHOOK）",
      );
    }
  }
  return { book, chapter, revision, nextBatch };
}

export interface SaveTranslationChapterChunkInput extends SaveTranslationChapterInput {
  chunkIndex: number;
  totalChunks: number;
  reset?: boolean;
  editId?: string;
}

export interface SaveTranslationChapterChunkResult {
  bookId: string;
  chapterId: string;
  chapterIndex: number;
  title: string;
  chunkIndex: number;
  totalChunks: number;
  receivedChunks: number;
  receivedChunkIndexes: number[];
  nextChunkIndex: number | null;
  completed: boolean;
  editId?: string;
  revision?: string;
  book?: BookRecord;
  chapter?: ChapterRecord;
  nextBatch?: number[];
}

/**
 * Chunked chapter saving for very long chapters. Partial chunks live under
 * translations/<bookId>/partials/<chapterId>.json and never touch book.json or
 * the final chapter file until every chunk has been received; finalization
 * reuses saveTranslationChapter's exact logic (image placeholders, title,
 * progress, PDF sync, webhooks).
 */
export async function saveTranslationChapterChunk(
  input: SaveTranslationChapterChunkInput,
): Promise<SaveTranslationChapterChunkResult> {
  const bookId = validateBookId(String(input.bookId || "").trim());
  return withBookLock(bookId, () => saveTranslationChapterChunkUnlocked(input, bookId));
}

async function saveTranslationChapterChunkUnlocked(
  input: SaveTranslationChapterChunkInput,
  bookId: string,
): Promise<SaveTranslationChapterChunkResult> {
  if (cancelledBookIds.has(bookId)) throw new Error("Book was deleted");
  const book = await readBookRecord(bookId);
  if (!book) throw new Error("Book not found");
  const chapter = resolveBookChapter(book, input.chapter);

  const totalChunks = Number(input.totalChunks);
  const chunkIndex = Number(input.chunkIndex);
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > 1000) {
    throw new Error("'total_chunks' must be an integer between 1 and 1000");
  }
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) {
    throw new Error("'chunk_index' must be an integer between 0 and total_chunks - 1");
  }
  if (typeof input.content !== "string" || input.content.length === 0) {
    throw new Error("'content' is required");
  }

  const providedTitle = typeof input.title === "string" ? input.title.trim() : "";
  let state = await readPartialChapterState(bookId, chapter.id);
  if (input.expectedRevision !== undefined) {
    checkChapterRevision(await readChapterVersion(bookId, chapter), input.expectedRevision);
  }
  if (input.editId !== undefined && (typeof input.editId !== "string" || !input.editId.trim() || input.expectedRevision === undefined)) {
    throw new Error("'editId' must be a non-empty string used with 'expectedRevision'");
  }
  if (input.reset === true) {
    if (chunkIndex !== 0) {
      throw new Error("'reset: true' must be used with chunk_index 0");
    }
    state = null;
  } else if (state && (state.expectedRevision !== input.expectedRevision || state.editId !== input.editId)) {
    throw new Error("Another chunked edit is in progress; use its 'expectedRevision' and 'editId', or explicitly restart with reset: true and chunk_index 0");
  } else if (state && state.totalChunks !== totalChunks) {
    if (chunkIndex === 0 && input.expectedRevision === undefined) {
      state = null;
    } else {
      throw new Error(
        `In-progress chunked save for chapter ${chapter.id} has total_chunks=${state.totalChunks}; use the same total_chunks or pass reset: true with chunk_index 0`,
      );
    }
  }
  if (!state && chunkIndex !== 0) {
    throw new Error("Chunked save must start with chunk_index 0");
  }
  if (state) {
    let nextMissing = 0;
    while (nextMissing < state.totalChunks && state.chunks[String(nextMissing)] !== undefined) {
      nextMissing += 1;
    }
    if (chunkIndex > nextMissing) {
      throw new Error(
        `Out-of-order chunk_index ${chunkIndex}; next expected chunk_index is ${nextMissing}`,
      );
    }
  }

  const title = providedTitle || state?.title || "";
  if (!title) {
    throw new Error(
      "'title' (Simplified Chinese chapter title) is required on the first chunk",
    );
  }

  const chunks: Record<string, string> = { ...(state?.chunks ?? {}) };
  // Idempotent retries: resending the same chunk_index overwrites that chunk.
  chunks[String(chunkIndex)] = input.content;
  const receivedChunkIndexes: number[] = [];
  for (let i = 0; i < totalChunks; i += 1) {
    if (typeof chunks[String(i)] === "string") receivedChunkIndexes.push(i);
  }
  const nextChunkIndex =
    receivedChunkIndexes.length === totalChunks
      ? null
      : (() => {
          for (let i = 0; i < totalChunks; i += 1) {
            if (typeof chunks[String(i)] !== "string") return i;
          }
          return null;
        })();
  const nextState: PartialChapterState = {
    version: 1,
    chapterId: chapter.id,
    title,
    totalChunks,
    chunks,
    updatedAt: new Date().toISOString(),
    expectedRevision: input.expectedRevision,
    editId: input.expectedRevision !== undefined ? state?.editId ?? input.editId ?? randomUUID() : undefined,
  };
  await writeJson(partialChapterPath(bookId, chapter.id), nextState);

  if (nextChunkIndex !== null) {
    return {
      bookId,
      chapterId: chapter.id,
      chapterIndex: chapter.index,
      title,
      chunkIndex,
      totalChunks,
      receivedChunks: receivedChunkIndexes.length,
      receivedChunkIndexes,
      nextChunkIndex,
      completed: false,
      editId: nextState.editId,
    };
  }

  const content = Array.from({ length: totalChunks }, (_, i) => chunks[String(i)] ?? "").join("");
  const result = await saveTranslationChapterUnlocked(
    { bookId, chapter: chapter.id, title, content, expectedRevision: nextState.expectedRevision },
    bookId,
  );
  return {
    bookId,
    chapterId: result.chapter.id,
    chapterIndex: result.chapter.index,
    title: result.chapter.title,
    chunkIndex,
    totalChunks,
    receivedChunks: totalChunks,
    receivedChunkIndexes,
    nextChunkIndex: null,
    completed: true,
    revision: result.revision,
    book: result.book,
    chapter: result.chapter,
    nextBatch: result.nextBatch,
  };
}

export interface PdfJobPage {
  page: number;
  blocks: Array<{
    blockId: string;
    text: string;
    translated: boolean;
    translation?: string;
  }>;
}

export async function getTranslationJob(
  bookIdInput: string,
  options: { processIllustrations?: boolean } = {},
): Promise<{
  book: BookRecord;
  pdf?: {
    layout: boolean;
    pageCount?: number;
    translatedPdfFile?: string;
    buildError?: string;
    pages: PdfJobPage[];
  };
  pendingChapters: number[];
  batch: number[];
  batchChapters: Array<{ index: number; id: string; title: string; sourcePath: string }>;
  toc: Array<{
    index: number;
    id: string;
    title: string;
    sourceTitle: string;
    sourcePath: string;
    status: string;
    titleTranslated: boolean;
  }>;
  ready: boolean;
  imageCount: number;
  imagesTranslated: number;
  imagesSkipped: number;
  pendingImages: string[];
  illustrations: ReturnType<typeof illustrationTranslationScope>;
  imagePrompt?: string;
  titleZhTranslated: boolean;
  authorZhTranslated: boolean;
  tocTranslationRequired: boolean;
  glossary: {
    path: string;
    exists: boolean;
    version: 1;
    entries: GlossaryEntry[];
    count: number;
    updatedAt?: string;
  };
  instructions: string;
  prompt: string;
}> {
  const bookId = validateBookId(bookIdInput);
  await initializePreprocessing();
  // Wait for prepared files, not webhook delivery: the webhook recipient
  // may itself call get_translation_job before acknowledging the request.
  const { pending } = await withBookLock(bookId, async () => ({
    pending: inFlight.get(bookId)?.preprocessing,
  }));
  await pending?.catch(() => undefined);
  const { processIllustrations } = options;
  const requestedDecision = processIllustrations === undefined
    ? undefined
    : processIllustrations ? "accepted" : "declined";
  const book = requestedDecision === undefined
    ? await withBookLock(bookId, () => readBookStatus(bookId))
    : await withBookLock(bookId, async () => {
        const current = await readBookStatus(bookId);
        if (current && (await readIllustrationDecision(bookId)) !== requestedDecision) {
          await writeJson(illustrationDecisionPath(bookId), { decision: requestedDecision });
        }
        return current;
      });
  if (!book) throw new Error("Book not found");
  const decision = requestedDecision ?? await readIllustrationDecision(bookId);
  const { glossary, exists: glossaryExists } = await readBookGlossary(bookId);
  const batch = book.currentBatch?.length ? book.currentBatch : pickBatch(book);
  const toc = book.chapters.map((chapter) => ({
    index: chapter.index,
    id: chapter.id,
    title: chapter.title,
    sourceTitle: chapter.sourceTitle ?? chapter.title,
    sourcePath: `/library/${book.id}/${chapter.sourceFile}`,
    status: chapter.status ?? "pending",
    titleTranslated: hasChinese(chapter.title),
  }));
  const titleZhTranslated = hasChinese(book.titleZh);
  const authorZhTranslated = !authorNeedsTranslation(book);
  const images = await collectBookImages(book);
  const pendingImages = images
    .filter((image) => !image.translated && !image.skipped)
    .map((image) => image.name);
  const illustrations = illustrationTranslationScope(bookId, decision, pendingImages.length);

  let pdf:
    | {
        layout: boolean;
        pageCount?: number;
        translatedPdfFile?: string;
        buildError?: string;
        pages: PdfJobPage[];
      }
    | undefined;
  if (book.sourceType === "pdf") {
    const layout = await readPdfLayout(book.id);
    const store = await readPdfTranslationStore(book.id);
    pdf = {
      layout: Boolean(layout),
      pageCount: book.pdfPageCount ?? layout?.pageCount,
      translatedPdfFile: book.translatedPdfFile,
      buildError: book.pdfBuildError,
      pages: layout
        ? layout.pages.map((page) => ({
            page: page.pageNumber,
            blocks: page.blocks.map((block) => {
              const resolved = resolveBlockTranslation(store.blocks[block.id]);
              return {
                blockId: block.id,
                text: block.text,
                translated: Boolean(resolved?.trim()),
                ...(resolved?.trim() ? { translation: resolved } : {}),
              };
            }),
          }))
        : [],
    };
  }

  return {
    book,
    ...(pdf ? { pdf } : {}),
    pendingChapters: pendingChapterIndexes(book),
    batch,
    batchChapters: batchChapterPayload(book, batch),
    toc,
    ready: book.totalDocuments > 0 && book.chapters.length > 0,
    imageCount: images.length,
    imagesTranslated: images.filter((image) => image.translated).length,
    imagesSkipped: images.filter((image) => image.skipped).length,
    pendingImages,
    illustrations,
    ...(illustrations.shouldProcess ? { imagePrompt: imageTranslationPrompt(book, "<image-name>") } : {}),
    titleZhTranslated,
    authorZhTranslated,
    tocTranslationRequired:
      !titleZhTranslated ||
      !authorZhTranslated ||
      toc.some((item) => !item.titleTranslated),
    glossary: {
      path: `/library/${book.id}/glossary.json`,
      exists: glossaryExists,
      version: 1,
      entries: glossary.entries,
      count: glossary.entries.length,
      ...(glossary.updatedAt ? { updatedAt: glossary.updatedAt } : {}),
    },
    instructions: translationInstructions(illustrations),
    prompt: buildTranslationPrompt(book, images.length, illustrations, glossary.entries),
  };
}

function splitPlanParts<T extends { chars: number }>(
  chapters: T[],
  partsCount: number,
): T[][] {
  const total = chapters.reduce((sum, item) => sum + item.chars, 0);
  const target = total / Math.max(1, partsCount);
  const parts: T[][] = [];
  let current: T[] = [];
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

async function readBookFileText(bookId: string, relativePath: string): Promise<string | null> {
  try {
    return await fs.readFile(path.join(bookDir(bookId), relativePath), "utf8");
  } catch {
    return null;
  }
}

/**
 * Server-side translation plan: pending chapters with character/block/image
 * counts and suggested parallel parts. Works fully over MCP for remote servers.
 */
export async function planBookTranslation(
  bookIdInput: string,
  options: { parts?: number; prompt?: boolean; processIllustrations?: boolean } = {},
) {
  const bookId = validateBookId(String(bookIdInput || "").trim());
  const job = await getTranslationJob(bookId, { processIllustrations: options.processIllustrations });
  const book = job.book;
  const pending = job.pendingChapters ?? [];
  const tocByIndex = new Map((job.toc ?? []).map((entry) => [entry.index, entry]));
  const chaptersById = new Map((book.chapters ?? []).map((chapter) => [chapter.id, chapter]));
  const items = [];
  for (const index of pending) {
    const entry = tocByIndex.get(index);
    if (!entry) continue;
    const chapter = chaptersById.get(entry.id);
    const sourceFile = chapter?.sourceFile || `source/${entry.id}.md`;
    const content = (await readBookFileText(bookId, sourceFile)) ?? "";
    items.push({
      index: entry.index,
      id: entry.id,
      title: entry.title,
      sourceTitle: entry.sourceTitle,
      sourcePath: entry.sourcePath,
      chars: content.length,
      blocks: parseTranslatedMarkdownBlocks(content).length,
      images: imageRefsInMarkdown(content).length,
    });
  }
  const totalChars = items.reduce((sum, item) => sum + item.chars, 0);
  const requestedParts = Number(options.parts);
  const partsCount =
    Number.isFinite(requestedParts) && requestedParts > 0
      ? Math.min(items.length || 1, Math.floor(requestedParts))
      : Math.min(items.length || 1, Math.max(1, Math.ceil(totalChars / 60000)));
  const parts = splitPlanParts(items, partsCount).map((list, i) => ({
    part: i + 1,
    from: list[0].index,
    to: list[list.length - 1].index,
    chapters: list.length,
    chars: list.reduce((sum, item) => sum + item.chars, 0),
    items: list,
  }));
  return {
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
    pendingImages: job.pendingImages,
    illustrations: job.illustrations,
    tocTranslationRequired: job.tocTranslationRequired,
    glossary: job.glossary,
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
    dispatch: {
      strategy: "parallel_subagents",
      suggestedSubagents: parts.length,
      instructions:
        `Dispatch one sub-agent per part in parallel. Give each sub-agent the bookId, its assigned chapter indexes/ids and source paths. Workers translate only their assigned chapter text and titles; they preserve image placeholders, never process illustrations and do not overlap chapters. Load the shared glossary at ${job.glossary.path} (${job.glossary.count} entries) with get_glossary, read source chapters with read_virtual_file (follow nextOffset), save with save_translation_chapter (or save_translation_chapter_chunk for very long chapters), and record newly discovered names/terms with update_glossary. The coordinating agent follows illustrations.instructions and independently updates titleZh/authorZh/chapter titles, calls rebuild_translated_pdf if PDF rebuild was deferred, and runs verify_translation.`,
    },
    ...(options.prompt ? { prompt: job.prompt, instructions: job.instructions } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Translation content-quality verification                            */
/* ------------------------------------------------------------------ */

export interface VerifyContentOptions {
  /** Treat warnings as failures too (default false: warnings never flip ok). */
  strict?: boolean;
  /** Require image completion even after the user chose text-only translation. */
  requireImageCompletion?: boolean;
  /** Offset for per-chapter stats (default 0). */
  offset?: number;
  /** Maximum per-chapter stats to return (default 100, max 500). */
  limit?: number;
}

export interface ChapterVerificationStats {
  chapter: number;
  chapterId: string;
  title: string;
  sourceTitle: string;
  sourceChars: number;
  translatedChars: number;
  charRatio: number;
  cjkChars: number;
  latinChars: number;
  letterChars: number;
  cjkRatio: number;
  sourceHeadings: number;
  translatedHeadings: number;
  sourceParagraphs: number;
  translatedParagraphs: number;
  missingNumbers: string[];
  glossaryMissing: Array<{ source: string; target: string }>;
  suspicious: boolean;
  reasons: string[];
}

const VERIFY_MIN_SOURCE_CHARS = 80;
const VERIFY_MIN_CJK_RATIO = 0.15;
const VERIFY_MAX_CHAPTER_LIMIT = 500;
const VERIFY_DEFAULT_CHAPTER_LIMIT = 100;

function roundRatio(value: number, digits = 3): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Strip Markdown noise (image paths, URLs, code, markers) before counting/analysis. */
export function stripMarkdownForAnalysis(markdown: string): string {
  return markdown
    .replace(/\r\n?/g, "\n")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/!\[[^\]]*\]\[[^\]]*\]/g, " ")
    .replace(/^>\s*\[图片占位\][^\n]*$/gm, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+[.)]\s+/gm, "")
    .replace(/[*_~>#|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extract normalized Arabic numeric tokens (years, percentages, decimals, etc.)
 * from Markdown. Single-digit plain integers are skipped because Chinese prose
 * often writes them as Chinese numerals (e.g. "3" -> "三"), which would create
 * noisy false positives; percentages and decimals are always kept.
 */
export function extractVerificationNumbers(markdown: string): string[] {
  let cleaned = stripMarkdownForAnalysis(markdown)
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/％/g, "%")
    // Normalize thousands separators (1,234,567 -> 1234567) without touching lists like "1,2,3".
    .replace(/\d{1,3}(?:,\d{3})+(?:\.\d+)?/g, (match) => match.replace(/,/g, ""));
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const match of cleaned.matchAll(/(\d+(?:\.\d+)?)(\s*%)?/g)) {
    const hasPercent = Boolean(match[2]);
    let [intPart, fracPart] = match[1].split(".");
    const hadDecimal = Boolean(fracPart);
    intPart = intPart.replace(/^0+(?=\d)/, "");
    if (fracPart) fracPart = fracPart.replace(/0+$/, "");
    const numeric = fracPart ? `${intPart}.${fracPart}` : intPart;
    if (!hasPercent && !hadDecimal && intPart.length < 2) continue;
    const token = hasPercent ? `${numeric}%` : numeric;
    if (seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Case-insensitive term match with ASCII word boundaries to avoid substring noise. */
export function glossaryTermOccurs(haystack: string, term: string): boolean {
  const needle = term.trim().normalize("NFKC");
  if (!needle) return false;
  const text = haystack.normalize("NFKC");
  const isAsciiWord = (ch: string) => /[A-Za-z0-9]/.test(ch);
  const first = needle[0] ?? "";
  const last = needle[needle.length - 1] ?? "";
  const body = escapeRegExpLiteral(needle).replace(/\s+/g, "\\s+");
  const pattern = `${isAsciiWord(first) ? "(?<![A-Za-z0-9])" : ""}${body}${isAsciiWord(last) ? "(?![A-Za-z0-9])" : ""}`;
  try {
    return new RegExp(pattern, "iu").test(text);
  } catch {
    return text.toLowerCase().includes(needle.toLowerCase());
  }
}

function countCjkChars(text: string): number {
  return text.match(/[\u3400-\u9fff]/g)?.length ?? 0;
}

function countLatinChars(text: string): number {
  return text.match(/[A-Za-z\u00c0-\u024f]/g)?.length ?? 0;
}

function countLetterChars(text: string): number {
  return text.match(/\p{L}/gu)?.length ?? 0;
}

function countVisibleChars(text: string): number {
  return text.replace(/\s+/g, "").length;
}

function structureCounts(markdown: string): { headings: number; paragraphs: number } {
  const blocks = parseTranslatedMarkdownBlocks(markdown);
  let headings = 0;
  let paragraphs = 0;
  for (const block of blocks) {
    if (block.kind === "heading") headings += 1;
    else if (block.text.trim()) paragraphs += 1;
  }
  return { headings, paragraphs };
}

function structureMismatchReasons(
  source: { headings: number; paragraphs: number },
  translated: { headings: number; paragraphs: number },
): string[] {
  const reasons: string[] = [];
  const headingDiff = Math.abs(source.headings - translated.headings);
  if (
    (source.headings > 0 && translated.headings === 0) ||
    (source.headings >= 2 && headingDiff >= Math.max(2, Math.ceil(source.headings * 0.5)))
  ) {
    reasons.push(
      `heading count mismatch (source ${source.headings}, translation ${translated.headings})`,
    );
  }
  const paragraphDiff = Math.abs(source.paragraphs - translated.paragraphs);
  if (
    (source.paragraphs >= 2 && translated.paragraphs === 0) ||
    (source.paragraphs >= 4 &&
      paragraphDiff >= Math.max(3, Math.ceil(source.paragraphs * 0.5)))
  ) {
    reasons.push(
      `paragraph count mismatch (source ${source.paragraphs}, translation ${translated.paragraphs})`,
    );
  }
  return reasons;
}

function chapterContentStats(params: {
  chapter: number;
  chapterId: string;
  title: string;
  sourceTitle: string;
  sourceText: string;
  translatedText: string;
  glossaryEntries: GlossaryEntry[];
  isPdf: boolean;
}): ChapterVerificationStats {
  const {
    chapter,
    chapterId,
    title,
    sourceTitle,
    sourceText,
    translatedText,
    glossaryEntries,
    isPdf,
  } = params;
  const sourcePlain = stripMarkdownForAnalysis(sourceText);
  const translatedPlain = stripMarkdownForAnalysis(translatedText);
  const sourceChars = countVisibleChars(sourcePlain);
  const translatedChars = countVisibleChars(translatedPlain);
  const charRatio = sourceChars > 0 ? roundRatio(translatedChars / sourceChars) : 1;
  const cjkChars = countCjkChars(translatedPlain);
  const latinChars = countLatinChars(translatedPlain);
  const letterChars = countLetterChars(translatedPlain);
  const cjkRatio = roundRatio(cjkChars / Math.max(1, letterChars));
  const sourceStructure = structureCounts(sourceText);
  const translatedStructure = structureCounts(translatedText);

  const reasons: string[] = [];
  const minRatio = isPdf ? 0.12 : 0.18;
  // Source-language agnostic: any chapter with real text should have a
  // comparable amount of translation and should predominantly be Chinese
  // (when the source itself is Chinese this naturally passes).
  const sourceExpectsTranslation = sourceChars >= VERIFY_MIN_SOURCE_CHARS;
  if (sourceExpectsTranslation) {
    if (charRatio < minRatio) {
      reasons.push(
        `low translation ratio ${charRatio} (source ${sourceChars} chars, translation ${translatedChars} chars)`,
      );
    }
    if (translatedChars >= 20 && cjkRatio < VERIFY_MIN_CJK_RATIO) {
      reasons.push(
        `low Chinese ratio ${cjkRatio} (possibly untranslated)`,
      );
    }
  }
  if (!isPdf) {
    reasons.push(...structureMismatchReasons(sourceStructure, translatedStructure));
  }

  const translatedNumbers = new Set(extractVerificationNumbers(translatedText));
  const missingNumbers = extractVerificationNumbers(sourceText).filter(
    (token) => !translatedNumbers.has(token),
  );

  const glossaryMissing: Array<{ source: string; target: string }> = [];
  for (const entry of glossaryEntries) {
    const sourceTerm = String(entry.source ?? "").trim();
    const targetTerm = String(entry.target ?? "").trim();
    if (!sourceTerm || !targetTerm) continue;
    if (!glossaryTermOccurs(sourcePlain, sourceTerm)) continue;
    if (!glossaryTermOccurs(translatedPlain, targetTerm)) {
      glossaryMissing.push({ source: sourceTerm, target: targetTerm });
    }
  }

  return {
    chapter,
    chapterId,
    title,
    sourceTitle,
    sourceChars,
    translatedChars,
    charRatio,
    cjkChars,
    latinChars,
    letterChars,
    cjkRatio,
    sourceHeadings: sourceStructure.headings,
    translatedHeadings: translatedStructure.headings,
    sourceParagraphs: sourceStructure.paragraphs,
    translatedParagraphs: translatedStructure.paragraphs,
    missingNumbers,
    glossaryMissing,
    suspicious: reasons.length > 0,
    reasons,
  };
}

/**
 * Server-side end-to-end verification of a translated book. Reads chapters,
 * source files, layout.json, README.md, toc.md and translated.pdf on the
 * server so it works identically over remote MCP. Content-quality findings
 * (coverage, CJK ratio, structure, numbers, glossary, images) are reported as
 * warnings plus structured `quality`/`contentChecks` fields so existing
 * hard checks keep their meaning; pass `strict: true` to make warnings fail.
 */
export async function verifyBookTranslation(
  bookIdInput: string,
  options: VerifyContentOptions = {},
) {
  const bookId = validateBookId(String(bookIdInput || "").trim());
  const job = await getTranslationJob(bookId);
  const book = job.book;
  const issues: string[] = [];
  const warnings: string[] = [];
  const pendingChapters = job.pendingChapters ?? [];
  const pendingImages = job.pendingImages;
  const imageCompletionRequired = options.requireImageCompletion === true ||
    job.illustrations.decision !== "declined";
  const toc = job.toc ?? [];
  const nonChineseTitles: Array<{ chapter: number; title: string }> = [];
  const blockMismatches: Array<{ chapter: number; blocks: number; expected: number }> = [];
  const missingImagePlaceholders: Array<{ chapter: number; missing: string[] }> = [];
  const imageOrderMismatches: Array<{ chapter: number }> = [];
  const allChapterStats: ChapterVerificationStats[] = [];
  const glossaryEntries = job.glossary?.entries ?? [];

  const strict = options.strict === true;
  const rawOffset = Number(options.offset);
  const offset =
    Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
  const rawLimit = Number(options.limit);
  const limit =
    Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(VERIFY_MAX_CHAPTER_LIMIT, Math.floor(rawLimit))
      : VERIFY_DEFAULT_CHAPTER_LIMIT;

  if (book.status !== "done") {
    issues.push(`book.status is ${book.status ?? "unknown"} (expected done)`);
  }
  if (pendingChapters.length > 0) {
    issues.push(
      `pendingChapters: ${pendingChapters.length} (${pendingChapters.slice(0, 10).join(", ")}${pendingChapters.length > 10 ? ", …" : ""})`,
    );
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
  if (imageCompletionRequired && pendingImages.length > 0) {
    issues.push(
      `pendingImages: ${pendingImages.length} (${pendingImages.slice(0, 10).join(", ")}${pendingImages.length > 10 ? ", …" : ""})`,
    );
  }

  const isPdf = book.sourceType === "pdf";
  const layout = isPdf ? await readPdfLayout(bookId) : null;
  if (isPdf && !layout) {
    warnings.push("layout.json not found; skipped PDF block-count verification");
  }

  const chaptersById = new Map((book.chapters ?? []).map((chapter) => [chapter.id, chapter]));
  let checkedChapters = 0;
  for (const entry of toc) {
    if (!hasChinese(entry.title)) {
      nonChineseTitles.push({ chapter: entry.index, title: entry.title });
    }
    if (entry.status !== "done") continue;
    checkedChapters += 1;
    const chapter = chaptersById.get(entry.id);
    const chapterText = await readBookFileText(bookId, chapter?.file || `chapters/${entry.id}.md`);
    if (chapterText === null) {
      issues.push(`chapter ${entry.index} file is missing`);
      continue;
    }
    if (isPdf && layout) {
      const expected = layout.chapters?.[entry.id]?.length ?? 0;
      const actual = parseTranslatedMarkdownBlocks(chapterText).length;
      if (actual !== expected) {
        blockMismatches.push({ chapter: entry.index, blocks: actual, expected });
      }
    }
    const sourceFile = chapter?.sourceFile || `source/${entry.id}.md`;
    const sourceText = await readBookFileText(bookId, sourceFile);
    if (sourceText === null) {
      warnings.push(`source ${entry.index} file is missing; image placeholder check skipped`);
      continue;
    }
    const sourceRefs = imageRefsInMarkdown(sourceText);
    if (sourceRefs.length > 0) {
      const chapterRefs = imageRefsInMarkdown(chapterText);
      const chapterKeys = new Set(chapterRefs.map(imageRefKey));
      const missing = missingImageRefs(sourceRefs, chapterRefs);
      if (missing.length > 0) {
        missingImagePlaceholders.push({ chapter: entry.index, missing });
      }
      const sourceKeys = sourceRefs.map(imageRefKey);
      const chapterOrder = chapterRefs
        .map(imageRefKey)
        .filter((key) => sourceKeys.includes(key));
      const expectedOrder = sourceKeys.filter((key) => chapterKeys.has(key));
      if (
        missing.length === 0 &&
        chapterOrder.length === expectedOrder.length &&
        chapterOrder.some((key, i) => key !== expectedOrder[i])
      ) {
        imageOrderMismatches.push({ chapter: entry.index });
      }
    }
    allChapterStats.push(
      chapterContentStats({
        chapter: entry.index,
        chapterId: entry.id,
        title: entry.title,
        sourceTitle: entry.sourceTitle ?? chapter?.sourceTitle ?? chapter?.title ?? entry.title,
        sourceText,
        translatedText: chapterText,
        glossaryEntries,
        isPdf,
      }),
    );
  }

  if (nonChineseTitles.length > 0) {
    issues.push(
      `nonChineseTitles: ${nonChineseTitles.map((item) => `${item.chapter}:${item.title}`).join(", ")}`,
    );
  }
  if (blockMismatches.length > 0) {
    issues.push(`PDF block mismatches: ${blockMismatches.length} chapter(s)`);
  }
  if (missingImagePlaceholders.length > 0) {
    issues.push(`missing image placeholders: ${missingImagePlaceholders.length} chapter(s)`);
  }
  if (imageOrderMismatches.length > 0) {
    warnings.push(
      `image placeholder order differs in ${imageOrderMismatches.length} chapter(s)`,
    );
  }

  const suspiciousChapters = allChapterStats
    .filter((stats) => stats.suspicious)
    .map((stats) => ({
      chapter: stats.chapter,
      chapterId: stats.chapterId,
      title: stats.title,
      reasons: stats.reasons,
      sourceChars: stats.sourceChars,
      translatedChars: stats.translatedChars,
      charRatio: stats.charRatio,
      cjkRatio: stats.cjkRatio,
    }));
  const missingNumbers = allChapterStats.flatMap((stats) =>
    stats.missingNumbers.map((number) => ({ chapter: stats.chapter, number })),
  );
  const glossaryInconsistencies = allChapterStats.flatMap((stats) =>
    stats.glossaryMissing.map((item) => ({
      chapter: stats.chapter,
      source: item.source,
      target: item.target,
    })),
  );
  const headingMismatches = allChapterStats
    .filter(
      (stats) =>
        stats.reasons.some((reason) => reason.startsWith("heading count mismatch")),
    )
    .map((stats) => ({
      chapter: stats.chapter,
      source: stats.sourceHeadings,
      translated: stats.translatedHeadings,
    }));
  const paragraphMismatches = allChapterStats
    .filter(
      (stats) =>
        stats.reasons.some((reason) => reason.startsWith("paragraph count mismatch")),
    )
    .map((stats) => ({
      chapter: stats.chapter,
      source: stats.sourceParagraphs,
      translated: stats.translatedParagraphs,
    }));

  const maxWarningMessages = 50;
  const suspiciousStats = allChapterStats.filter((stats) => stats.suspicious);
  for (const stats of suspiciousStats.slice(0, maxWarningMessages)) {
    warnings.push(
      `chapter ${stats.chapter} content warning: ${stats.reasons.join("; ")}`,
    );
  }
  if (suspiciousStats.length > maxWarningMessages) {
    warnings.push(
      `... and ${suspiciousStats.length - maxWarningMessages} more chapter(s) with content warnings`,
    );
  }
  const missingNumberChapters = allChapterStats.filter(
    (stats) => stats.missingNumbers.length > 0,
  );
  for (const stats of missingNumberChapters.slice(0, maxWarningMessages)) {
    const shown = stats.missingNumbers.slice(0, 20);
    const more =
      stats.missingNumbers.length > shown.length
        ? ` (+${stats.missingNumbers.length - shown.length} more)`
        : "";
    warnings.push(
      `chapter ${stats.chapter}: missing number(s) ${shown.join(", ")}${more}`,
    );
  }
  if (missingNumberChapters.length > maxWarningMessages) {
    warnings.push(
      `... and ${missingNumberChapters.length - maxWarningMessages} more chapter(s) with missing numbers`,
    );
  }
  const glossaryChapterStats = allChapterStats.filter(
    (stats) => stats.glossaryMissing.length > 0,
  );
  for (const stats of glossaryChapterStats.slice(0, maxWarningMessages)) {
    const shown = stats.glossaryMissing.slice(0, 10);
    const more =
      stats.glossaryMissing.length > shown.length
        ? ` (+${stats.glossaryMissing.length - shown.length} more)`
        : "";
    warnings.push(
      `chapter ${stats.chapter}: glossary terms not matched: ${shown
        .map((item) => `"${item.source}" → "${item.target}"`)
        .join("; ")}${more}`,
    );
  }
  if (glossaryChapterStats.length > maxWarningMessages) {
    warnings.push(
      `... and ${glossaryChapterStats.length - maxWarningMessages} more chapter(s) with glossary inconsistencies`,
    );
  }

  const totalSourceChars = allChapterStats.reduce(
    (sum, stats) => sum + stats.sourceChars,
    0,
  );
  const totalTranslatedChars = allChapterStats.reduce(
    (sum, stats) => sum + stats.translatedChars,
    0,
  );
  const totalCjkChars = allChapterStats.reduce((sum, stats) => sum + stats.cjkChars, 0);
  const totalLatinChars = allChapterStats.reduce(
    (sum, stats) => sum + stats.latinChars,
    0,
  );
  const totalLetterChars = allChapterStats.reduce(
    (sum, stats) => sum + stats.letterChars,
    0,
  );
  const quality = {
    analyzedChapters: allChapterStats.length,
    sourceChars: totalSourceChars,
    translatedChars: totalTranslatedChars,
    charRatio:
      totalSourceChars > 0
        ? roundRatio(totalTranslatedChars / totalSourceChars)
        : 1,
    cjkChars: totalCjkChars,
    latinChars: totalLatinChars,
    cjkRatio: roundRatio(totalCjkChars / Math.max(1, totalLetterChars)),
    suspiciousChapterCount: suspiciousChapters.length,
    suspiciousChapterIndexes: suspiciousChapters.map((item) => item.chapter),
    lowRatioChapterIndexes: allChapterStats
      .filter((stats) => stats.reasons.some((reason) => reason.startsWith("low translation ratio")))
      .map((stats) => stats.chapter),
    untranslatedChapterIndexes: allChapterStats
      .filter((stats) => stats.reasons.some((reason) => reason.startsWith("low Chinese ratio")))
      .map((stats) => stats.chapter),
    structureMismatchChapterIndexes: allChapterStats
      .filter((stats) =>
        stats.reasons.some(
          (reason) =>
            reason.startsWith("heading count mismatch") ||
            reason.startsWith("paragraph count mismatch"),
        ),
      )
      .map((stats) => stats.chapter),
    missingNumberCount: missingNumbers.length,
    missingNumberChapterIndexes: missingNumberChapters.map((stats) => stats.chapter),
    glossaryInconsistencyCount: glossaryInconsistencies.length,
    glossaryInconsistentChapterIndexes: glossaryChapterStats.map((stats) => stats.chapter),
    glossaryEntriesChecked: glossaryEntries.length,
    missingImagePlaceholderCount: missingImagePlaceholders.reduce(
      (sum, item) => sum + item.missing.length,
      0,
    ),
    missingImagePlaceholderChapters: missingImagePlaceholders.length,
    imageOrderMismatchChapters: imageOrderMismatches.length,
    blockMismatchChapters: blockMismatches.length,
    nonChineseTitleCount: nonChineseTitles.length,
    thresholds: {
      minSourceChars: VERIFY_MIN_SOURCE_CHARS,
      minTranslationRatio: isPdf ? 0.12 : 0.18,
      minCjkRatio: VERIFY_MIN_CJK_RATIO,
    },
  };
  const pagedChapters = allChapterStats.slice(offset, offset + limit);
  const hasMore = offset + pagedChapters.length < allChapterStats.length;
  const pagination = {
    total: allChapterStats.length,
    offset,
    limit,
    returned: pagedChapters.length,
    hasMore,
    nextOffset: hasMore ? offset + pagedChapters.length : null,
  };

  if (isPdf) {
    if (!job.pdf?.translatedPdfFile) {
      issues.push("translatedPdfFile is missing");
    }
    if (job.pdf?.buildError) {
      issues.push(`pdfBuildError: ${job.pdf.buildError}`);
    }
    const stat = await fs.stat(translatedPdfPath(bookId)).catch(() => null);
    if (!stat) {
      issues.push("translated.pdf is missing");
    } else if (stat.size === 0) {
      issues.push("translated.pdf is empty");
    }
  }

  const readme = await readBookFileText(bookId, "README.md");
  const tocFile = await readBookFileText(bookId, "toc.md");
  if (readme === null || tocFile === null) {
    warnings.push("README.md or toc.md not found");
  }

  return {
    ok: issues.length === 0 && (!strict || warnings.length === 0),
    strict,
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
    pendingImagesTotal: pendingImages.length,
    illustrationDecision: job.illustrations.decision,
    imageCompletionRequired,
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
    suspiciousChapters,
    missingNumbers,
    glossaryInconsistencies,
    quality,
    contentChecks: {
      summary: quality,
      suspiciousChapters,
      missingNumbers,
      glossaryInconsistencies,
      headingMismatches,
      paragraphMismatches,
      chapters: pagedChapters,
      pagination,
    },
    issues,
    warnings,
  };
}

/**
 * Per-chapter PDF layout block counts (and optionally block ids) so remote
 * batch-save can validate paragraph counts without reading layout.json locally.
 */
export async function getPdfChapterBlocks(
  bookIdInput: string,
  options: { includeBlockIds?: boolean } = {},
) {
  const bookId = validateBookId(String(bookIdInput || "").trim());
  const book = await readBookRecord(bookId);
  if (!book) throw new Error("Book not found");
  if (book.sourceType !== "pdf") throw new Error("Book is not a PDF book");
  const layout = await readPdfLayout(bookId);
  if (!layout) throw new Error("缺少 PDF 版式数据（layout.json）");
  const chapters: Record<string, { blocks: number; blockIds?: string[] }> = {};
  for (const chapter of book.chapters) {
    const entries = layout.chapters?.[chapter.id] ?? [];
    chapters[chapter.id] = {
      blocks: entries.length,
      ...(options.includeBlockIds
        ? { blockIds: entries.map((entry) => entry.blockId) }
        : {}),
    };
  }
  return {
    ok: true,
    bookId,
    pageCount: layout.pageCount,
    chapters,
  };
}

function validateImageName(input: string): string {
  const name = String(input || "").trim();
  if (
    !name ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("..") ||
    !/^[a-zA-Z0-9._-]+$/.test(name)
  ) {
    throw new Error("Invalid image name");
  }
  if (!IMAGE_MIME_BY_EXT[path.extname(name).toLowerCase()]) {
    throw new Error("Unsupported image type");
  }
  return name;
}

async function collectBookImages(book: BookRecord): Promise<BookImageInfo[]> {
  const imagesDir = path.join(bookDir(book.id), "images");
  let entries;
  try {
    entries = await fs.readdir(imagesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const translated = new Set(book.translatedImages ?? []);
  const skipped = new Set(book.skippedImages ?? []);
  const images: BookImageInfo[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const mime = IMAGE_MIME_BY_EXT[path.extname(entry.name).toLowerCase()];
    if (!mime) continue;
    const stat = await fs.stat(path.join(imagesDir, entry.name)).catch(() => null);
    if (!stat) continue;
    images.push({
      name: entry.name,
      path: `${VFS_ROOT}/${book.id}/images/${entry.name}`,
      url: `/api/books/${book.id}/images/${encodeURIComponent(entry.name)}`,
      size: stat.size,
      mime,
      translated: translated.has(entry.name),
      skipped: skipped.has(entry.name),
    });
  }
  return images.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Lightweight image progress counts for book lists / detail views. Counts the
 * real files under images/ (ignoring subdirectories such as images/original/)
 * so deleted or stale entries in translatedImages/skippedImages do not skew
 * the totals.
 */
async function withImageCounts(book: BookRecord): Promise<BookRecord> {
  const imagesDir = path.join(bookDir(book.id), "images");
  let names: string[] = [];
  try {
    const entries = await fs.readdir(imagesDir, { withFileTypes: true });
    names = entries
      .filter(
        (entry) =>
          entry.isFile() &&
          Boolean(IMAGE_MIME_BY_EXT[path.extname(entry.name).toLowerCase()]),
      )
      .map((entry) => entry.name);
  } catch {
    names = [];
  }
  const existing = new Set(names);
  const translated = new Set(
    (book.translatedImages ?? []).filter((name) => existing.has(name)),
  );
  const skipped = new Set(
    (book.skippedImages ?? []).filter(
      (name) => existing.has(name) && !translated.has(name),
    ),
  );
  return {
    ...book,
    imageCount: names.length,
    imagesTranslated: translated.size,
    imagesSkipped: skipped.size,
  };
}

export function imageTranslationPrompt(book: BookRecord, name: string): string {
  return [
    `请直接查看这张书籍插图（bookId: ${book.id}，文件: ${name}），不要使用 OCR 工具。`,
    "1. 识别图中所有外文文字（如韩文、英文、俄文等），结合书籍主题翻译为自然流畅的简体中文。",
    "2. 重建整张图片：保持原图的版式、配色、字体风格、图表结构、插画与装饰元素，只把外文文字替换为中文；数字、“PART 01”等编号保留。",
    "3. 用图像编辑/生成工具重建图片后，把结果以 PNG/JPEG/WebP 的 base64 传给 save_book_image 的 image_base64；也可以生成完整 SVG（需包含 width、height、viewBox，中文文字使用 font-family=\"Noto Sans SC\"，不要引用外部资源）传给 svg。",
    "4. 截图、对话框、界面等难以重建的图片可使用图注模式：调用 save_book_image 并传 mode: \"caption\" 与 caption_zh: \"中文图注\"（或直接传 caption: \"中文图注\"）；服务器会保留原图并在下方绘制干净的中文图注栏（支持 PNG/JPEG/WebP）。",
    "5. 如果图片没有外文文字或已经是中文，调用 save_book_image 并传 mark_skipped: true（或 mode: \"skip\"）。",
    "6. 批量处理：先用 claim_book_images 领取带租约的待处理图片列表，再用 save_book_images 一次提交多张结果（每项支持 image_base64 / svg / caption / mark_skipped，逐项返回成功或错误，失败项不会标记完成）；领取不表示完成，未完成可用 release_book_images 释放，租约过期后可被重新领取。",
    "7. 不要修改图片文件名和图片占位路径；图片保存后会自动覆盖阅读器使用的原图（原图备份在 images/original/，可用 restore_book_images 回滚，也可用 get_book_image 的 original: true 或图片 URL ?variant=original 查看原图）。处理进度与失败原因可用 get_image_workflow / audit_book_images 查询。",
    `8. 处理完继续下一张，直到 get_translation_job 返回的 pendingImages 为空。`,
  ].join("\n");
}

export const IMAGE_WORKFLOW_INSTRUCTIONS =
  "Illustration workflow: call claim_book_images (count, worker, lease_seconds) to lease pending images without marking them done; inspect each with get_book_image (or original: true to view the untouched backup), rebuild foreign text with an image tool/SVG, or use caption mode for screenshots (save_book_image mode: \"caption\" + caption_zh / caption) to keep the original image and render a Chinese caption bar underneath. Submit multiple results with save_book_images (per-item ok/error, partial failures never mark items done), release unfinished leases with release_book_images, inspect progress/errors with get_image_workflow and audit_book_images, and roll back accidental changes with restore_book_images (from images/original/). Use ?variant=original and ?thumb=1&w=360 on the image route for original preview and thumbnails.";

export async function listBookImages(bookIdInput: string): Promise<{
  book: BookRecord;
  images: BookImageInfo[];
  pendingImages: string[];
  imagePrompt: string;
  workflow: {
    counts: ReturnType<typeof buildWorkflowSummary>["counts"];
    activeClaims: ReturnType<typeof buildWorkflowSummary>["activeClaims"];
    expiredClaims: ReturnType<typeof buildWorkflowSummary>["expiredClaims"];
    recentErrors: ReturnType<typeof buildWorkflowSummary>["recentErrors"];
    modeCounts: ReturnType<typeof buildWorkflowSummary>["modeCounts"];
  };
}> {
  const bookId = validateBookId(String(bookIdInput || "").trim());
  const book = await readBookRecord(bookId);
  if (!book) throw new Error("Book not found");
  const { state, images } = await loadReconciledImageWorkflow(book);
  const pendingImages = images
    .filter((image) => !image.translated && !image.skipped)
    .map((image) => image.name);
  const summary = buildWorkflowSummary(book, images, state);
  return {
    book,
    images,
    pendingImages,
    imagePrompt: imageTranslationPrompt(book, "<image-name>"),
    workflow: {
      counts: summary.counts,
      activeClaims: summary.activeClaims,
      expiredClaims: summary.expiredClaims,
      recentErrors: summary.recentErrors,
      modeCounts: summary.modeCounts,
    },
  };
}

export async function getBookImage(
  bookIdInput: string,
  imageNameInput: string,
  options: { original?: boolean } = {},
): Promise<{
  book: BookRecord;
  name: string;
  filePath: string;
  data: Buffer;
  mime: string;
  url: string;
  translated: boolean;
  skipped: boolean;
  prompt: string;
  variant: "translated" | "original";
  original: boolean;
}> {
  const bookId = validateBookId(String(bookIdInput || "").trim());
  const name = validateImageName(imageNameInput);
  const book = await readBookRecord(bookId);
  if (!book) throw new Error("Book not found");
  const original = options.original === true;
  const imagesDir = path.join(bookDir(bookId), "images");
  const filePath = original ? path.join(imagesDir, "original", name) : path.join(imagesDir, name);
  let data: Buffer;
  try {
    data = await fs.readFile(filePath);
  } catch {
    throw new Error(original ? `Original image backup not found: ${name}` : `Image not found: ${name}`);
  }
  const baseUrl = `/api/books/${bookId}/images/${encodeURIComponent(name)}`;
  return {
    book,
    name,
    filePath,
    data,
    mime: IMAGE_MIME_BY_EXT[path.extname(name).toLowerCase()] || "application/octet-stream",
    url: original ? `${baseUrl}?variant=original` : baseUrl,
    translated: (book.translatedImages ?? []).includes(name),
    skipped: (book.skippedImages ?? []).includes(name),
    prompt: imageTranslationPrompt(book, name),
    variant: original ? "original" : "translated",
    original,
  };
}

export function detectImageMime(data: Buffer): string | null {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString("ascii") === "RIFF" &&
    data.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (data.length >= 6 && data.subarray(0, 4).toString("ascii") === "GIF8") {
    return "image/gif";
  }
  return null;
}

let chineseFontsRegistered = false;

async function renderRebuiltImage(
  input: { svg?: string; imageBase64?: string },
  ext: string,
): Promise<Buffer> {
  const { createCanvas, loadImage, GlobalFonts } = await import("@napi-rs/canvas");
  let source: Buffer;
  let fromSvg = false;
  if (typeof input.svg === "string" && input.svg.trim()) {
    source = Buffer.from(input.svg, "utf8");
    fromSvg = true;
  } else {
    const raw = String(input.imageBase64 ?? "")
      .replace(/^data:[^;]+;base64,/, "")
      .trim();
    if (!raw) throw new Error("Provide 'image_base64' or 'svg' for the rebuilt image");
    source = Buffer.from(raw, "base64");
    if (source.length < 16) throw new Error("Invalid base64 image data");
    if (!detectImageMime(source)) {
      throw new Error("Unsupported rebuilt image data; expected PNG, JPEG, WebP or GIF");
    }
  }

  const expectedMime = IMAGE_MIME_BY_EXT[ext];
  if (!fromSvg && detectImageMime(source) === expectedMime) {
    return source;
  }

  if (!chineseFontsRegistered) {
    for (const file of ["NotoSansSC-Regular.otf", "NotoSansSC-Bold.otf"]) {
      const fontPath = path.resolve(process.cwd(), "assets", "fonts", file);
      try {
        await fs.access(fontPath);
        GlobalFonts.registerFromPath(fontPath, "Noto Sans SC");
      } catch {
        // Font files are optional when the model returns a raster image.
      }
    }
    chineseFontsRegistered = true;
  }

  const image = await loadImage(source);
  if (!image.width || !image.height) throw new Error("Rebuilt image has invalid dimensions");
  if (image.width > 8192 || image.height > 8192) {
    throw new Error("Rebuilt image is too large (max 8192px per side)");
  }
  const canvas = createCanvas(image.width, image.height);
  const ctx = canvas.getContext("2d");
  const targetExt = ext === ".jpeg" ? ".jpg" : ext;
  if (targetExt !== ".png" && targetExt !== ".webp") {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.drawImage(image, 0, 0);
  if (targetExt === ".png") return canvas.toBuffer("image/png");
  if (targetExt === ".webp") return canvas.toBuffer("image/webp", 92);
  return canvas.toBuffer("image/jpeg", 92);
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function imageWorkflowPath(bookId: string): string {
  return path.join(bookDir(bookId), IMAGE_WORKFLOW_FILE);
}

async function readImageWorkflow(bookId: string): Promise<ImageWorkflowState> {
  let raw: unknown = null;
  try {
    raw = JSON.parse(await fs.readFile(imageWorkflowPath(bookId), "utf8"));
  } catch {
    raw = null;
  }
  return normalizeImageWorkflowState(raw, bookId);
}

async function writeImageWorkflow(bookId: string, state: ImageWorkflowState): Promise<void> {
  state.version = IMAGE_WORKFLOW_VERSION;
  state.bookId = bookId;
  state.updatedAt = new Date().toISOString();
  await writeJson(imageWorkflowPath(bookId), state);
}

function imageBaseFields(bookId: string, name: string, size: number, mime: string, translated: boolean, skipped: boolean): BookImageInfo {
  return {
    name,
    path: `${VFS_ROOT}/${bookId}/images/${name}`,
    url: `/api/books/${bookId}/images/${encodeURIComponent(name)}`,
    size,
    mime,
    translated,
    skipped,
  };
}

function decorateBookImage(image: BookImageInfo, entry: ImageWorkflowEntry, bookId: string): BookImageInfo {
  const encoded = encodeURIComponent(image.name);
  return {
    ...image,
    status: entry.status,
    mode: entry.mode,
    attempts: entry.attempts,
    claimedBy: entry.claimedBy,
    leaseExpiry: entry.leaseExpiry,
    lastError: entry.lastError,
    note: entry.note,
    updatedAt: entry.updatedAt,
    width: entry.width,
    height: entry.height,
    originalBackup: entry.originalBackup,
    originalUrl: `/api/books/${bookId}/images/${encoded}?variant=original`,
    thumbUrl: `/api/books/${bookId}/images/${encoded}?thumb=1&w=360`,
  };
}

async function loadReconciledImageWorkflow(
  book: BookRecord,
): Promise<{ state: ImageWorkflowState; images: BookImageInfo[] }> {
  const images = await collectBookImages(book);
  const state = await readImageWorkflow(book.id);
  const imagesDir = path.join(bookDir(book.id), "images");
  const existingNames = new Set(images.map((image) => image.name));
  for (const name of Object.keys(state.images)) {
    if (!existingNames.has(name)) delete state.images[name];
  }
  for (let index = 0; index < images.length; index += 1) {
    const image = images[index];
    const entry = state.images[image.name] ?? createImageWorkflowEntry();
    applyBookImageStatus(entry, { translated: image.translated, skipped: image.skipped });
    entry.size = image.size;
    entry.originalBackup = await pathExists(path.join(imagesDir, "original", image.name));
    state.images[image.name] = entry;
    images[index] = decorateBookImage(image, entry, book.id);
  }
  return { state, images };
}

interface WorkflowClaimInfo {
  name: string;
  worker: string;
  leaseExpiry: string;
}

function buildWorkflowSummary(
  book: BookRecord,
  images: BookImageInfo[],
  state: ImageWorkflowState,
  nowMs = Date.now(),
) {
  const pendingNames = images
    .filter((image) => !image.translated && !image.skipped)
    .map((image) => image.name);
  const pendingSet = new Set(pendingNames);
  const activeClaims: WorkflowClaimInfo[] = [];
  const expiredClaims: WorkflowClaimInfo[] = [];
  const modeCounts: Record<ImageWorkflowMode, number> = { rebuild: 0, caption: 0, skip: 0 };
  let failed = 0;
  for (const image of images) {
    const entry = state.images[image.name] ?? createImageWorkflowEntry();
    if (entry.mode) modeCounts[entry.mode] += 1;
    if (!pendingSet.has(image.name)) continue;
    if (entry.status === "failed") failed += 1;
    if (entry.claimedBy) {
      const claim = { name: image.name, worker: entry.claimedBy, leaseExpiry: entry.leaseExpiry ?? "" };
      if (isLeaseActive(entry, nowMs)) activeClaims.push(claim);
      else expiredClaims.push(claim);
    }
  }
  const recentErrors = Object.entries(state.images)
    .filter(([, entry]) => entry.lastError)
    .map(([name, entry]) => ({
      name,
      error: entry.lastError as string,
      attempts: entry.attempts,
      mode: entry.mode,
      updatedAt: entry.updatedAt,
    }))
    .sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))
    .slice(0, RECENT_ERRORS_LIMIT);
  const recentHistory = Object.entries(state.images)
    .flatMap(([name, entry]) => entry.history.map((item) => ({ name, ...item })))
    .sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")))
    .slice(0, RECENT_HISTORY_LIMIT);
  const pending = boundedNames(pendingNames, PENDING_NAMES_LIMIT);
  const counts = {
    total: images.length,
    pending: pendingNames.length,
    rebuilt: images.filter((image) => image.translated).length,
    skipped: images.filter((image) => image.skipped).length,
    claimed: activeClaims.length,
    failed,
  };
  return {
    counts,
    summary: counts,
    pending,
    activeClaims,
    expiredClaims,
    recentErrors,
    recentHistory,
    modeCounts,
    book,
  };
}

export interface ClaimBookImagesInput {
  bookId: string;
  count?: number;
  worker?: string;
  leaseSeconds?: number;
  includePrompt?: boolean;
}

export async function claimBookImages(input: ClaimBookImagesInput) {
  const bookId = validateBookId(String(input.bookId || "").trim());
  const requestedCount = clampClaimCount(input.count ?? CLAIM_DEFAULT_COUNT);
  const worker = sanitizeWorkerLabel(input.worker);
  const leaseSeconds = clampLeaseSeconds(input.leaseSeconds ?? CLAIM_DEFAULT_LEASE_SECONDS);
  return withBookLock(bookId, async () => {
    if (cancelledBookIds.has(bookId)) throw new Error("Book was deleted");
    const book = await readBookRecord(bookId);
    if (!book) throw new Error("Book not found");
    const { state, images } = await loadReconciledImageWorkflow(book);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const leaseExpiry = new Date(nowMs + leaseSeconds * 1000).toISOString();
    const eligible = images.filter((image) => {
      if (image.translated || image.skipped) return false;
      const entry = state.images[image.name];
      if (!entry || !entry.claimedBy) return true;
      return !isLeaseActive(entry, nowMs);
    });
    const picked = eligible.slice(0, requestedCount);
    const claimed = picked.map((image) => {
      const entry = state.images[image.name] ?? createImageWorkflowEntry();
      const previousError = entry.lastError;
      entry.claimedBy = worker;
      entry.leaseExpiry = leaseExpiry;
      entry.updatedAt = nowIso;
      appendWorkflowHistory(entry, {
        at: nowIso,
        action: "claim",
        status: entry.status,
        worker,
        note: `lease ${leaseSeconds}s`,
      });
      state.images[image.name] = entry;
      return {
        name: image.name,
        url: image.url,
        originalUrl: `/api/books/${bookId}/images/${encodeURIComponent(image.name)}?variant=original`,
        mime: image.mime,
        size: image.size,
        status: entry.status,
        attempts: entry.attempts,
        previousError,
        prompt: imageTranslationPrompt(book, image.name),
      };
    });
    if (claimed.length > 0) await writeImageWorkflow(bookId, state);
    const summary = buildWorkflowSummary(book, images, state, nowMs);
    const claimedNames = claimed.map((item) => item.name);
    return {
      ok: true,
      bookId,
      worker,
      count: claimed.length,
      claimedNames,
      claimed,
      leaseSeconds,
      leaseExpiry: claimed.length > 0 ? leaseExpiry : null,
      pendingImagesRemaining: Math.max(0, summary.counts.pending - summary.activeClaims.length),
      pendingImages: summary.pending.items,
      pendingImagesTotal: summary.pending.total,
      pendingImagesTruncated: summary.pending.truncated,
      summary: summary.counts,
      activeClaims: summary.activeClaims,
      expiredClaims: summary.expiredClaims,
      nextSteps:
        "Inspect each claimed image with get_book_image (original: true previews the untouched backup), rebuild or caption it, then submit with save_book_images (or save_book_image); release unfinished names with release_book_images. Claiming never marks images done; expired leases may be reclaimed by another worker.",
      ...(input.includePrompt
        ? {
            imagePrompt: imageTranslationPrompt(book, "<image-name>"),
            instructions: IMAGE_WORKFLOW_INSTRUCTIONS,
          }
        : {}),
    };
  });
}

export interface ReleaseBookImagesInput {
  bookId: string;
  names?: string[];
  all?: boolean;
  worker?: string;
}

export async function releaseBookImages(input: ReleaseBookImagesInput) {
  const bookId = validateBookId(String(input.bookId || "").trim());
  const rawNames = Array.isArray(input.names)
    ? input.names
    : typeof input.names === "string"
      ? [input.names]
      : [];
  const all = input.all === true;
  if (!all && rawNames.length === 0) throw new Error("Provide 'names' or all: true");
  const worker = input.worker ? sanitizeWorkerLabel(input.worker) : null;
  return withBookLock(bookId, async () => {
    if (cancelledBookIds.has(bookId)) throw new Error("Book was deleted");
    const book = await readBookRecord(bookId);
    if (!book) throw new Error("Book not found");
    const { state, images } = await loadReconciledImageWorkflow(book);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const existingNames = new Set(images.map((image) => image.name));
    let targetNames: string[];
    if (all) {
      targetNames = images
        .map((image) => image.name)
        .filter((name) => {
          const entry = state.images[name];
          return Boolean(entry?.claimedBy && (!worker || entry.claimedBy === worker));
        });
    } else {
      targetNames = Array.from(new Set(rawNames.map((name) => validateImageName(String(name || "").trim()))));
    }
    const releasedNames: string[] = [];
    const notReleased: Array<{ name: string; reason: string }> = [];
    for (const name of targetNames) {
      const entry = state.images[name];
      if (!existingNames.has(name)) {
        notReleased.push({ name, reason: "Image not found" });
        continue;
      }
      if (!entry || !entry.claimedBy) {
        notReleased.push({ name, reason: "Not currently claimed" });
        continue;
      }
      if (worker && entry.claimedBy !== worker) {
        notReleased.push({ name, reason: `Claimed by ${entry.claimedBy}` });
        continue;
      }
      entry.claimedBy = null;
      entry.leaseExpiry = null;
      entry.updatedAt = nowIso;
      appendWorkflowHistory(entry, {
        at: nowIso,
        action: "release",
        status: entry.status,
        ...(worker ? { worker } : {}),
      });
      state.images[name] = entry;
      releasedNames.push(name);
    }
    if (releasedNames.length > 0) await writeImageWorkflow(bookId, state);
    const summary = buildWorkflowSummary(book, images, state, nowMs);
    return {
      ok: true,
      bookId,
      releasedCount: releasedNames.length,
      releasedNames,
      notReleased,
      pendingImages: summary.pending.items,
      pendingImagesTotal: summary.pending.total,
      pendingImagesTruncated: summary.pending.truncated,
      summary: summary.counts,
      activeClaims: summary.activeClaims,
      expiredClaims: summary.expiredClaims,
    };
  });
}

export interface SaveBookImagesItemInput {
  name?: string;
  imageBase64?: string;
  svg?: string;
  markSkipped?: boolean;
  caption?: string;
  captionZh?: string;
  mode?: string;
  worker?: string;
}

export interface SaveBookImageInput extends SaveBookImagesItemInput {
  bookId: string;
  name: string;
}

function resolveSaveImageMode(input: SaveBookImagesItemInput): {
  mode: ImageWorkflowMode;
  caption?: string;
} {
  const rawMode = typeof input.mode === "string" ? input.mode.trim().toLowerCase() : "";
  if (rawMode && rawMode !== "rebuild" && rawMode !== "caption" && rawMode !== "skip") {
    throw new Error("Invalid image mode; use rebuild, caption or skip");
  }
  const captionRaw =
    typeof input.caption === "string"
      ? input.caption
      : typeof input.captionZh === "string"
        ? input.captionZh
        : "";
  const caption = captionRaw.trim();
  if (input.markSkipped === true || rawMode === "skip") return { mode: "skip" };
  if (rawMode === "caption" || caption) {
    if (!caption) {
      throw new Error("Caption text is required when mode is caption (provide caption or caption_zh)");
    }
    return { mode: "caption", caption };
  }
  return { mode: "rebuild" };
}

async function attemptSaveBookImageLocked(
  book: BookRecord,
  state: ImageWorkflowState,
  images: BookImageInfo[],
  raw: SaveBookImagesItemInput,
  defaultWorker?: string,
): Promise<{ image: BookImageInfo; mode: ImageWorkflowMode; entry: ImageWorkflowEntry }> {
  const name = validateImageName(String(raw.name || "").trim());
  const imagesDir = path.join(bookDir(book.id), "images");
  const targetPath = path.join(imagesDir, name);
  if (!(await pathExists(targetPath))) throw new Error(`Image not found: ${name}`);
  const originalPath = path.join(imagesDir, "original", name);
  const ext = path.extname(name).toLowerCase();
  const nowIso = new Date().toISOString();
  const entry = state.images[name] ?? createImageWorkflowEntry();
  applyBookImageStatus(entry, {
    translated: (book.translatedImages ?? []).includes(name),
    skipped: (book.skippedImages ?? []).includes(name),
  });
  let resolved: { mode: ImageWorkflowMode; caption?: string };
  try {
    resolved = resolveSaveImageMode(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    entry.attempts += 1;
    entry.lastError = message;
    if (!(book.translatedImages ?? []).includes(name) && !(book.skippedImages ?? []).includes(name)) {
      entry.status = "failed";
    }
    entry.updatedAt = nowIso;
    appendWorkflowHistory(entry, {
      at: nowIso,
      action: "fail",
      worker: raw.worker ?? defaultWorker ?? null,
      error: message,
    });
    state.images[name] = entry;
    throw error;
  }
  const mode = resolved.mode;
  const worker = raw.worker ?? defaultWorker;
  try {
    let outputSize: number | null = null;
    let imageDims: { width: number; height: number } | null = null;
    let note: string | null = null;
    if (mode === "skip") {
      book.skippedImages = Array.from(new Set([...(book.skippedImages ?? []), name]));
      book.translatedImages = (book.translatedImages ?? []).filter((item) => item !== name);
    } else if (mode === "caption") {
      const caption = resolved.caption as string;
      const source = (await pathExists(originalPath))
        ? await fs.readFile(originalPath)
        : await fs.readFile(targetPath);
      const rendered = await renderCaptionImage({ source, caption, ext });
      await fs.mkdir(path.dirname(originalPath), { recursive: true });
      if (!(await pathExists(originalPath))) await fs.copyFile(targetPath, originalPath);
      const tmpPath = `${targetPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      await fs.writeFile(tmpPath, rendered.data);
      await fs.rename(tmpPath, targetPath);
      outputSize = rendered.data.length;
      imageDims = { width: rendered.width, height: rendered.height };
      note = `caption: ${caption.slice(0, 200)}`;
      book.translatedImages = Array.from(new Set([...(book.translatedImages ?? []), name]));
      book.skippedImages = (book.skippedImages ?? []).filter((item) => item !== name);
    } else {
      const output = await renderRebuiltImage(
        { svg: raw.svg, imageBase64: raw.imageBase64 },
        ext,
      );
      await fs.mkdir(path.dirname(originalPath), { recursive: true });
      if (!(await pathExists(originalPath))) await fs.copyFile(targetPath, originalPath);
      const tmpPath = `${targetPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      await fs.writeFile(tmpPath, output);
      await fs.rename(tmpPath, targetPath);
      outputSize = output.length;
      imageDims = await probeImageDimensions(output);
      book.translatedImages = Array.from(new Set([...(book.translatedImages ?? []), name]));
      book.skippedImages = (book.skippedImages ?? []).filter((item) => item !== name);
    }
    book.updatedAt = nowIso;
    const stat = await fs.stat(targetPath).catch(() => null);
    if (!imageDims && stat && stat.size > 0) {
      const bytes = await fs.readFile(targetPath).catch(() => null);
      if (bytes) imageDims = await probeImageDimensions(bytes);
    }
    entry.status = mode === "skip" ? "skipped" : "rebuilt";
    entry.mode = mode;
    entry.attempts += 1;
    entry.lastError = null;
    entry.note = note;
    entry.claimedBy = null;
    entry.leaseExpiry = null;
    entry.updatedAt = nowIso;
    entry.size = outputSize ?? stat?.size ?? null;
    entry.width = imageDims?.width ?? entry.width;
    entry.height = imageDims?.height ?? entry.height;
    entry.originalBackup = await pathExists(originalPath);
    appendWorkflowHistory(entry, {
      at: nowIso,
      action: mode === "skip" ? "skip" : "save",
      status: entry.status,
      mode,
      ...(worker ? { worker } : {}),
      ...(note ? { note } : {}),
    });
    state.images[name] = entry;
    const index = images.findIndex((image) => image.name === name);
    let savedImage: BookImageInfo;
    if (index >= 0) {
      const base: BookImageInfo = {
        ...images[index],
        translated: (book.translatedImages ?? []).includes(name),
        skipped: (book.skippedImages ?? []).includes(name),
        size: entry.size ?? images[index].size,
      };
      images[index] = decorateBookImage(base, entry, book.id);
      savedImage = images[index];
    } else {
      savedImage = decorateBookImage(
        imageBaseFields(
          book.id,
          name,
          entry.size ?? 0,
          IMAGE_MIME_BY_EXT[ext] || "application/octet-stream",
          (book.translatedImages ?? []).includes(name),
          (book.skippedImages ?? []).includes(name),
        ),
        entry,
        book.id,
      );
    }
    return { image: savedImage, mode, entry };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    entry.attempts += 1;
    entry.lastError = message;
    if (!(book.translatedImages ?? []).includes(name) && !(book.skippedImages ?? []).includes(name)) {
      entry.status = "failed";
      entry.mode = mode;
    }
    entry.claimedBy = null;
    entry.leaseExpiry = null;
    entry.updatedAt = nowIso;
    appendWorkflowHistory(entry, {
      at: nowIso,
      action: "fail",
      mode,
      ...(worker ? { worker } : {}),
      error: message,
    });
    entry.originalBackup = await pathExists(originalPath);
    state.images[name] = entry;
    const index = images.findIndex((image) => image.name === name);
    if (index >= 0) images[index] = decorateBookImage(images[index], entry, book.id);
    throw error;
  }
}

export async function saveBookImage(input: SaveBookImageInput): Promise<{
  book: BookRecord;
  image: BookImageInfo;
  pendingImages: string[];
  mode: ImageWorkflowMode;
}> {
  const bookId = validateBookId(String(input.bookId || "").trim());
  validateImageName(input.name);
  return withBookLock(bookId, async () => {
    if (cancelledBookIds.has(bookId)) throw new Error("Book was deleted");
    const book = await readBookRecord(bookId);
    if (!book) throw new Error("Book not found");
    const { state, images } = await loadReconciledImageWorkflow(book);
    try {
      const result = await attemptSaveBookImageLocked(book, state, images, input, input.worker);
      await writeJson(path.join(bookDir(bookId), "book.json"), book);
      await writeImageWorkflow(bookId, state);
      return {
        book,
        image: result.image,
        pendingImages: images
          .filter((item) => !item.translated && !item.skipped)
          .map((item) => item.name),
        mode: result.mode,
      };
    } catch (error) {
      let safeName: string | null = null;
      try {
        safeName = validateImageName(input.name);
      } catch {
        safeName = null;
      }
      if (safeName && state.images[safeName]) {
        await writeImageWorkflow(bookId, state).catch(() => undefined);
      }
      throw error;
    }
  });
}

export async function saveBookImages(input: {
  bookId: string;
  items: SaveBookImagesItemInput[];
  worker?: string;
}) {
  const bookId = validateBookId(String(input.bookId || "").trim());
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new Error("Provide a non-empty 'items' array");
  }
  return withBookLock(bookId, async () => {
    if (cancelledBookIds.has(bookId)) throw new Error("Book was deleted");
    const book = await readBookRecord(bookId);
    if (!book) throw new Error("Book not found");
    const { state, images } = await loadReconciledImageWorkflow(book);
    const existingNames = new Set(images.map((image) => image.name));
    const results: Array<Record<string, unknown>> = [];
    let savedCount = 0;
    let failedCount = 0;
    let stateChanged = false;
    for (const rawItem of input.items) {
      const source =
        rawItem && typeof rawItem === "object"
          ? (rawItem as Record<string, unknown>)
          : {};
      const item: SaveBookImagesItemInput = {
        name: typeof source.name === "string" ? source.name : "",
        imageBase64:
          typeof source.imageBase64 === "string"
            ? source.imageBase64
            : typeof source.image_base64 === "string"
              ? source.image_base64
              : undefined,
        svg: typeof source.svg === "string" ? source.svg : undefined,
        markSkipped: source.markSkipped === true || source.mark_skipped === true,
        caption: typeof source.caption === "string" ? source.caption : undefined,
        captionZh:
          typeof source.captionZh === "string"
            ? source.captionZh
            : typeof source.caption_zh === "string"
              ? source.caption_zh
              : undefined,
        mode: typeof source.mode === "string" ? source.mode : undefined,
        worker: typeof source.worker === "string" ? source.worker : undefined,
      };
      const rawName = String(item.name ?? "").trim();
      let name: string;
      try {
        name = validateImageName(rawName);
      } catch (error) {
        failedCount += 1;
        results.push({
          name: rawName || null,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (!existingNames.has(name)) {
        failedCount += 1;
        results.push({ name, ok: false, error: `Image not found: ${name}` });
        continue;
      }
      let attemptedMode: ImageWorkflowMode | null = null;
      try {
        attemptedMode = resolveSaveImageMode(item).mode;
      } catch {
        attemptedMode = null;
      }
      try {
        const result = await attemptSaveBookImageLocked(
          book,
          state,
          images,
          { ...item, name },
          input.worker,
        );
        await writeJson(path.join(bookDir(bookId), "book.json"), book);
        stateChanged = true;
        savedCount += 1;
        results.push({
          name,
          ok: true,
          mode: result.mode,
          status: result.entry.status,
          image: result.image,
        });
      } catch (error) {
        stateChanged = true;
        failedCount += 1;
        results.push({
          name,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          ...(attemptedMode ? { mode: attemptedMode } : {}),
        });
      }
      await writeImageWorkflow(bookId, state);
    }
    if (stateChanged) await writeImageWorkflow(bookId, state);
    const summary = buildWorkflowSummary(book, images, state);
    return {
      ok: true,
      bookId,
      savedCount,
      failedCount,
      partial: failedCount > 0,
      results,
      imagesTranslated: (book.translatedImages ?? []).length,
      imagesSkipped: (book.skippedImages ?? []).length,
      pendingImages: summary.pending.items,
      pendingImagesTotal: summary.pending.total,
      pendingImagesTruncated: summary.pending.truncated,
      summary: summary.counts,
    };
  });
}

export interface RestoreBookImagesInput {
  bookId: string;
  names?: string[];
  all?: boolean;
  asSkipped?: boolean;
  markSkipped?: boolean;
  worker?: string;
}

export async function restoreBookImages(input: RestoreBookImagesInput) {
  const bookId = validateBookId(String(input.bookId || "").trim());
  const rawNames = Array.isArray(input.names)
    ? input.names
    : typeof input.names === "string"
      ? [input.names]
      : [];
  const all = input.all === true;
  if (!all && rawNames.length === 0) throw new Error("Provide 'names' or all: true");
  const asSkipped = input.asSkipped === true || input.markSkipped === true;
  const worker = input.worker ? sanitizeWorkerLabel(input.worker) : null;
  return withBookLock(bookId, async () => {
    if (cancelledBookIds.has(bookId)) throw new Error("Book was deleted");
    const book = await readBookRecord(bookId);
    if (!book) throw new Error("Book not found");
    const { state, images } = await loadReconciledImageWorkflow(book);
    const imagesDir = path.join(bookDir(bookId), "images");
    let targetNames: string[];
    if (all) {
      const translated = new Set(book.translatedImages ?? []);
      const set = new Set<string>();
      for (const image of images) {
        if (await pathExists(path.join(imagesDir, "original", image.name))) set.add(image.name);
      }
      for (const name of translated) {
        if (typeof name === "string" && name) set.add(name);
      }
      for (const image of images) {
        if (translated.has(image.name)) set.add(image.name);
      }
      targetNames = Array.from(set);
    } else {
      targetNames = Array.from(new Set(rawNames.map((name) => validateImageName(String(name || "").trim()))));
    }
    const nowIso = new Date().toISOString();
    const restoredNames: string[] = [];
    const failed: Array<{ name: string; error: string }> = [];
    const results: Array<Record<string, unknown>> = [];
    let bookChanged = false;
    let stateChanged = false;
    for (const name of targetNames) {
      let backupPath: string;
      try {
        validateImageName(name);
        backupPath = path.join(imagesDir, "original", name);
      } catch (error) {
        failed.push({ name, error: error instanceof Error ? error.message : String(error) });
        results.push({ name, ok: false, error: "Invalid image name" });
        continue;
      }
      if (!(await pathExists(backupPath))) {
        const error = `Original backup not found: images/original/${name}`;
        failed.push({ name, error });
        results.push({ name, ok: false, error });
        continue;
      }
      try {
        const targetPath = path.join(imagesDir, name);
        await fs.mkdir(path.dirname(targetPath), { recursive: true });
        const tmpPath = `${targetPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
        await fs.copyFile(backupPath, tmpPath);
        await fs.rename(tmpPath, targetPath);
        book.translatedImages = (book.translatedImages ?? []).filter((item) => item !== name);
        book.skippedImages = (book.skippedImages ?? []).filter((item) => item !== name);
        if (asSkipped) {
          book.skippedImages = Array.from(new Set([...book.skippedImages, name]));
        }
        book.updatedAt = nowIso;
        bookChanged = true;
        const entry = state.images[name] ?? createImageWorkflowEntry();
        entry.status = asSkipped ? "skipped" : "pending";
        entry.mode = asSkipped ? "skip" : null;
        entry.claimedBy = null;
        entry.leaseExpiry = null;
        entry.lastError = null;
        entry.note = "Restored original from images/original/";
        entry.updatedAt = nowIso;
        entry.originalBackup = true;
        const stat = await fs.stat(targetPath).catch(() => null);
        entry.size = stat?.size ?? null;
        const bytes = await fs.readFile(targetPath).catch(() => null);
        const dims = bytes ? await probeImageDimensions(bytes) : null;
        if (dims) {
          entry.width = dims.width;
          entry.height = dims.height;
        }
        appendWorkflowHistory(entry, {
          at: nowIso,
          action: "restore",
          status: entry.status,
          mode: entry.mode,
          ...(worker ? { worker } : {}),
          note: asSkipped ? "restored original and marked skipped" : "restored original to pending",
        });
        state.images[name] = entry;
        stateChanged = true;
        const index = images.findIndex((image) => image.name === name);
        if (index >= 0) {
          images[index] = decorateBookImage(
            {
              ...images[index],
              translated: false,
              skipped: asSkipped,
              size: entry.size ?? images[index].size,
            },
            entry,
            bookId,
          );
        }
        restoredNames.push(name);
        results.push({ name, ok: true, status: entry.status, mode: entry.mode });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failed.push({ name, error: message });
        results.push({ name, ok: false, error: message });
      }
    }
    if (bookChanged) await writeJson(path.join(bookDir(bookId), "book.json"), book);
    if (stateChanged) await writeImageWorkflow(bookId, state);
    const summary = buildWorkflowSummary(book, images, state);
    return {
      ok: failed.length === 0,
      bookId,
      restoredCount: restoredNames.length,
      restoredNames,
      failed,
      results,
      ...(failed.length > 0
        ? { error: failed.map((item) => `${item.name}: ${item.error}`).join("; ") }
        : {}),
      imagesTranslated: (book.translatedImages ?? []).length,
      imagesSkipped: (book.skippedImages ?? []).length,
      pendingImages: summary.pending.items,
      pendingImagesTotal: summary.pending.total,
      pendingImagesTruncated: summary.pending.truncated,
      summary: summary.counts,
    };
  });
}

export async function getImageWorkflow(bookIdInput: string) {
  const bookId = validateBookId(String(bookIdInput || "").trim());
  const book = await readBookRecord(bookId);
  if (!book) throw new Error("Book not found");
  const { state, images } = await loadReconciledImageWorkflow(book);
  const summary = buildWorkflowSummary(book, images, state);
  return {
    ok: true,
    bookId,
    version: state.version,
    updatedAt: state.updatedAt,
    counts: summary.counts,
    summary: summary.summary,
    activeClaims: summary.activeClaims,
    expiredClaims: summary.expiredClaims,
    pendingImages: summary.pending.items,
    pendingNames: summary.pending.items,
    pendingImagesTotal: summary.pending.total,
    pendingImagesTruncated: summary.pending.truncated,
    recentErrors: summary.recentErrors,
    recentHistory: summary.recentHistory,
    modeCounts: summary.modeCounts,
  };
}

export async function auditBookImages(bookIdInput: string) {
  const bookId = validateBookId(String(bookIdInput || "").trim());
  return withBookLock(bookId, async () => {
    if (cancelledBookIds.has(bookId)) throw new Error("Book was deleted");
    const book = await readBookRecord(bookId);
    if (!book) throw new Error("Book not found");
    const { state, images } = await loadReconciledImageWorkflow(book);
    const imagesDir = path.join(bookDir(bookId), "images");
    const nowMs = Date.now();
    const checkedAt = new Date(nowMs).toISOString();
    const imageNames = new Set(images.map((image) => image.name));
    const translatedList = Array.from(new Set(book.translatedImages ?? []));
    const skippedList = Array.from(new Set(book.skippedImages ?? []));
    const skippedSet = new Set(skippedList);
    const pendingSet = new Set(
      images.filter((image) => !image.translated && !image.skipped).map((image) => image.name),
    );
    const translatedFilesMissing: string[] = [];
    const unreadableImages: string[] = [];
    const zeroByteImages: string[] = [];
    const backupMissingForRebuilt: string[] = [];
    const backupsPresentForRebuilt: string[] = [];
    const invalidDimensions: Array<{ name: string; width?: number; height?: number; reason: string }> = [];
    const translatedSkippedOverlap = translatedList.filter((name) => skippedSet.has(name));
    const staleClaims: Array<{
      name: string;
      claimedBy: string;
      leaseExpiry: string | null;
      reason: string;
    }> = [];
    const fileChecks: Array<{
      name: string;
      size: number;
      mime: string;
      width: number | null;
      height: number | null;
      valid: boolean;
      translated: boolean;
      skipped: boolean;
      originalBackup: boolean;
    }> = [];

    for (const name of translatedList) {
      if (!imageNames.has(name)) translatedFilesMissing.push(name);
      let safe = false;
      try {
        validateImageName(name);
        safe = true;
      } catch {
        safe = false;
      }
      const backupExists = safe
        ? await pathExists(path.join(imagesDir, "original", name))
        : false;
      if (backupExists) backupsPresentForRebuilt.push(name);
      else backupMissingForRebuilt.push(name);
    }

    for (const image of images) {
      const targetPath = path.join(imagesDir, image.name);
      let data: Buffer | null = null;
      try {
        data = await fs.readFile(targetPath);
      } catch {
        data = null;
      }
      const entry = state.images[image.name] ?? createImageWorkflowEntry();
      const originalBackup = await pathExists(path.join(imagesDir, "original", image.name));
      let width: number | null = null;
      let height: number | null = null;
      let valid = false;
      if (!data) {
        unreadableImages.push(image.name);
      } else if (data.length <= 0) {
        zeroByteImages.push(image.name);
      } else {
        const dims = await probeImageDimensions(data);
        if (!dims) {
          unreadableImages.push(image.name);
        } else {
          width = dims.width;
          height = dims.height;
          if (
            dims.width <= 0 ||
            dims.height <= 0 ||
            dims.width > MAX_IMAGE_DIMENSION ||
            dims.height > MAX_IMAGE_DIMENSION
          ) {
            invalidDimensions.push({
              name: image.name,
              width: dims.width,
              height: dims.height,
              reason: `outside 1..${MAX_IMAGE_DIMENSION}px`,
            });
          } else {
            valid = true;
          }
        }
      }
      entry.size = data ? data.length : 0;
      entry.width = width ?? entry.width;
      entry.height = height ?? entry.height;
      entry.originalBackup = originalBackup;
      state.images[image.name] = entry;
      fileChecks.push({
        name: image.name,
        size: data ? data.length : 0,
        mime: image.mime,
        width,
        height,
        valid,
        translated: image.translated,
        skipped: image.skipped,
        originalBackup,
      });
    }

    for (const [name, entry] of Object.entries(state.images)) {
      if (!entry.claimedBy) continue;
      if (!pendingSet.has(name)) {
        staleClaims.push({
          name,
          claimedBy: entry.claimedBy,
          leaseExpiry: entry.leaseExpiry,
          reason: imageNames.has(name)
            ? "image is already translated, skipped or not pending"
            : "claimed image no longer exists",
        });
      } else if (isClaimExpired(entry, nowMs)) {
        staleClaims.push({
          name,
          claimedBy: entry.claimedBy,
          leaseExpiry: entry.leaseExpiry,
          reason: entry.leaseExpiry ? "lease expired" : "missing lease expiry",
        });
      }
    }

    const issues: string[] = [];
    for (const name of translatedFilesMissing) {
      issues.push(`Translated image file missing: ${name}`);
    }
    for (const name of unreadableImages) issues.push(`Image is unreadable/corrupt: ${name}`);
    for (const name of zeroByteImages) issues.push(`Image is zero-byte: ${name}`);
    for (const name of backupMissingForRebuilt) {
      issues.push(`Original backup missing for rebuilt image: ${name}`);
    }
    for (const name of translatedSkippedOverlap) {
      issues.push(`Image listed as both translated and skipped: ${name}`);
    }
    for (const item of invalidDimensions) {
      issues.push(`Image has invalid dimensions: ${item.name} (${item.reason})`);
    }
    for (const item of staleClaims) {
      issues.push(`Stale claim on ${item.name}: ${item.reason} (${item.claimedBy})`);
    }

    if (images.length > 0 || (await pathExists(imageWorkflowPath(bookId)))) {
      await writeImageWorkflow(bookId, state);
    }
    const summary = buildWorkflowSummary(book, images, state, nowMs);
    const boundedIssues = issues.slice(0, AUDIT_LIST_LIMIT);
    const audit = {
      ok: issues.length === 0,
      issues: boundedIssues,
      issuesTotal: issues.length,
      issuesTruncated: issues.length > boundedIssues.length,
      pendingImages: summary.pending.items,
      pendingImagesTotal: summary.pending.total,
      pendingImagesTruncated: summary.pending.truncated,
      translatedFilesMissing,
      unreadableImages,
      zeroByteImages,
      backupMissingForRebuilt,
      backupsPresentForRebuilt,
      translatedSkippedOverlap,
      invalidDimensions,
      staleClaims,
      fileChecks,
    };
    return {
      ok: audit.ok,
      bookId,
      checkedAt,
      summary: summary.counts,
      counts: summary.counts,
      pendingImages: summary.pending.items,
      pendingImagesTotal: summary.pending.total,
      pendingImagesTruncated: summary.pending.truncated,
      activeClaims: summary.activeClaims,
      expiredClaims: summary.expiredClaims,
      recentErrors: summary.recentErrors,
      modeCounts: summary.modeCounts,
      audit,
    };
  });
}

export interface SavePdfPageTranslationInput {
  bookId: string;
  page?: number | string;
  blocks?: Array<{ blockId: string; text: string }> | Record<string, string>;
  translations?: Record<string, string> | Array<{ blockId: string; text: string }>;
  rebuild?: boolean;
}

function normalizePdfBlockInputs(
  blocks: SavePdfPageTranslationInput["blocks"] | SavePdfPageTranslationInput["translations"],
): Array<{ blockId: string; text: string }> {
  if (!blocks) return [];
  if (Array.isArray(blocks)) {
    return blocks.map((entry) => ({
      blockId: String(entry?.blockId ?? "").trim(),
      text: String(entry?.text ?? ""),
    }));
  }
  if (typeof blocks === "object") {
    return Object.entries(blocks).map(([blockId, text]) => ({
      blockId: String(blockId).trim(),
      text: String(text ?? ""),
    }));
  }
  return [];
}

export async function savePdfPageTranslation(
  input: SavePdfPageTranslationInput,
): Promise<{
  book: BookRecord;
  updated: number;
  translatedPdfFile?: string;
  pdfBuildError?: string;
  warnings?: string[];
}> {
  const bookId = validateBookId(String(input.bookId || "").trim());
  return withBookLock(bookId, async () => {
    if (cancelledBookIds.has(bookId)) throw new Error("Book was deleted");
    const book = await readBookRecord(bookId);
    if (!book) throw new Error("Book not found");
    if (book.sourceType !== "pdf") {
      throw new Error("Book is not a PDF book");
    }
    const layout = await readPdfLayout(bookId);
    if (!layout) {
      throw new Error("缺少 PDF 版式数据（layout.json），请重新上传或重新解析该 PDF");
    }
    const store = await readPdfTranslationStore(bookId);
    const items = [
      ...normalizePdfBlockInputs(input.blocks),
      ...normalizePdfBlockInputs(input.translations),
    ].filter((item) => item.blockId);
    if (items.length === 0) {
      throw new Error("'blocks' is required: pass [{ blockId, text }] or { blockId: text }");
    }

    const known = new Set<string>();
    for (const page of layout.pages) {
      for (const block of page.blocks) known.add(block.id);
    }
    const rawPage = input.page === undefined || input.page === null || input.page === ""
      ? null
      : Number(input.page);
    const pageFilter = Number.isFinite(rawPage) && (rawPage as number) > 0 ? (rawPage as number) : null;

    const unknown: string[] = [];
    const wrongPage: string[] = [];
    for (const item of items) {
      if (!known.has(item.blockId)) {
        unknown.push(item.blockId);
        continue;
      }
      if (pageFilter !== null && !item.blockId.startsWith(`p${pageFilter}-`)) {
        wrongPage.push(item.blockId);
      }
    }
    if (unknown.length > 0) {
      throw new Error(
        `Unknown PDF blockId: ${unknown.slice(0, 5).join(", ")}${unknown.length > 5 ? ` (+${unknown.length - 5})` : ""}`,
      );
    }
    if (wrongPage.length > 0) {
      throw new Error(
        `blockId does not belong to page ${pageFilter}: ${wrongPage.slice(0, 5).join(", ")}`,
      );
    }

    let updated = 0;
    for (const item of items) {
      const text = item.text.trim();
      if (!text) {
        if (store.blocks[item.blockId]) {
          delete store.blocks[item.blockId];
          updated += 1;
        }
        continue;
      }
      store.blocks[item.blockId] = { text };
      updated += 1;
    }
    store.updatedAt = new Date().toISOString();
    await writeJson(pdfTranslationsPath(bookId), store);

    let warnings: string[] | undefined;
    const hasTranslations = Object.keys(store.blocks).length > 0;
    if (input.rebuild !== false) {
      if (hasTranslations) {
        try {
          const result = await rebuildTranslatedPdf(book, store);
          warnings = result.warnings;
        } catch (error) {
          book.pdfBuildError = error instanceof Error ? error.message : String(error);
        }
      } else {
        // All translations were removed: drop the stale translated PDF.
        try {
          await fs.rm(translatedPdfPath(bookId), { force: true });
        } catch {
          // ignore
        }
        delete book.translatedPdfFile;
        delete book.translatedPdfUpdatedAt;
        delete book.pdfBuildError;
        if (book.status === "done") {
          const doneChapters = book.chapters.filter((chapter) => chapter.status === "done").length;
          book.status = "translating";
          book.translatedDocuments = doneChapters;
          book.progress = book.totalDocuments > 0
            ? Math.round((doneChapters / book.totalDocuments) * 100)
            : 0;
          book.message = "等待翻译";
        }
      }
    }

    // When every text block in the PDF has a translation, the layout-preserving
    // translated PDF is complete even if chapters were saved via the structured
    // block tool instead of save_translation_chapter.
    const textBlocks = layout.pages.flatMap((page) => page.blocks);
    const allBlocksTranslated =
      textBlocks.length > 0 &&
      textBlocks.every((block) => resolveBlockTranslation(store.blocks[block.id]).trim().length > 0);
    if (allBlocksTranslated && hasTranslations && book.translatedPdfFile) {
      book.status = "done";
      book.progress = 100;
      book.translatedDocuments = book.totalDocuments;
      book.message = "翻译完成";
    }
    book.updatedAt = new Date().toISOString();
    await writeJson(path.join(bookDir(bookId), "book.json"), book);
    return {
      book,
      updated,
      translatedPdfFile: book.translatedPdfFile,
      pdfBuildError: book.pdfBuildError,
      ...(warnings && warnings.length > 0 ? { warnings } : {}),
    };
  });
}

export async function rebuildBookTranslatedPdf(bookIdInput: string): Promise<{
  book: BookRecord;
  translatedPdfFile?: string;
  pdfBuildError?: string;
  warnings?: string[];
}> {
  const bookId = validateBookId(String(bookIdInput || "").trim());
  return withBookLock(bookId, async () => {
    if (cancelledBookIds.has(bookId)) throw new Error("Book was deleted");
    const book = await readBookRecord(bookId);
    if (!book) throw new Error("Book not found");
    if (book.sourceType !== "pdf") {
      throw new Error("Book is not a PDF book");
    }
    const store = await readPdfTranslationStore(bookId);
    if (Object.keys(store.blocks).length === 0) {
      throw new Error("尚无已保存的 PDF 译文");
    }
    const result = await rebuildTranslatedPdf(book, store);
    book.updatedAt = new Date().toISOString();
    await writeJson(path.join(bookDir(bookId), "book.json"), book);
    return {
      book,
      translatedPdfFile: book.translatedPdfFile,
      pdfBuildError: book.pdfBuildError,
      ...(result.warnings && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
    };
  });
}

export interface UpdateBookTitlesInput {
  bookId: string;
  titleZh?: string;
  authorZh?: string;
  titles?: Array<{ chapter: number | string; title: string }>;
}

export async function updateBookTitles(
  input: UpdateBookTitlesInput,
): Promise<BookRecord> {
  const bookId = validateBookId(String(input.bookId || "").trim());
  return withBookLock(bookId, async () => {
    if (cancelledBookIds.has(bookId)) throw new Error("Book was deleted");
    const book = await readBookRecord(bookId);
    if (!book) throw new Error("Book not found");

    const titleZh = String(input.titleZh ?? "").trim();
    if (titleZh) book.titleZh = titleZh;
    const authorZh = String(input.authorZh ?? "").trim();
    if (authorZh) book.authorZh = authorZh;

    const titles = Array.isArray(input.titles) ? input.titles : [];
    const chapterTitles = new Map<ChapterRecord, string>();
    for (const item of titles) {
      const rawChapter = String(item?.chapter ?? "").trim();
      const title = String(item?.title ?? "").trim();
      if (!rawChapter || !title) continue;
      chapterTitles.set(resolveBookChapter(book, rawChapter), title);
    }
    for (const [chapter, title] of chapterTitles) {
      if (chapter.title === title) continue;
      await archiveChapter(bookId, chapter.id, await readChapterVersion(bookId, chapter));
      chapter.title = title;
      chapter.revisionSeed = randomUUID();
    }

    if (!titleZh && !authorZh && chapterTitles.size === 0) {
      throw new Error("Provide 'titleZh', 'authorZh' and/or 'titles' to update");
    }

    book.updatedAt = new Date().toISOString();
    await writeTocAndReadme(book);
    await writeJson(path.join(bookDir(bookId), "book.json"), book);
    return book;
  });
}

export const PREPROCESS_WORK_DIR = ".preprocess";
export const PREPROCESS_JOB_FILE = ".preprocess-job.json";
const preprocessWorkDir = path.join(TRANSLATIONS_DIR, PREPROCESS_WORK_DIR);

interface PreprocessJob {
  token: string;
  force: boolean;
  storedName: string;
  sourceVersion: string;
  sourceName: string;
  sourceType: NonNullable<BookRecord["sourceType"]>;
  state: PreprocessState;
}

function preprocessPreviousDir(id: string): string {
  return path.join(preprocessWorkDir, `${id}.previous`);
}

function missingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function readPreprocessJob(id: string): Promise<PreprocessJob | null> {
  try {
    const raw = await fs.readFile(path.join(bookDir(id), PREPROCESS_JOB_FILE), "utf8");
    return JSON.parse(raw) as PreprocessJob;
  } catch (error) {
    if (missingFile(error)) return null;
    throw error;
  }
}

async function writePreprocessJob(id: string, job: PreprocessJob): Promise<void> {
  await writeJson(path.join(bookDir(id), PREPROCESS_JOB_FILE), job);
}

function stateForJob(job: PreprocessJob, stage: PreprocessStage, label: string, progress = 0): PreprocessState {
  return {
    stage,
    label,
    progress,
    startedAt: job.state.startedAt,
    updatedAt: new Date().toISOString(),
    ...(stage === "error" ? { retryable: true } : {}),
  };
}

function isPreprocessing(state?: PreprocessState): boolean {
  return Boolean(state && state.stage !== "done" && state.stage !== "error");
}

function preparingBook(id: string, job: PreprocessJob): BookRecord {
  const title = stripBookExtension(job.sourceName);
  return {
    id,
    uploadId: id,
    sourceName: job.sourceName,
    title,
    titleZh: title,
    targetLang: "zh-CN",
    status: job.state.stage === "error" ? "error" : "translating",
    progress: 0,
    message: job.state.label,
    preprocess: job.state,
    totalDocuments: 0,
    translatedDocuments: 0,
    createdAt: job.state.startedAt,
    updatedAt: job.state.updatedAt,
    translationMode: "model",
    sourceType: job.sourceType,
    chapters: [],
  };
}

async function readBookStatus(id: string): Promise<BookRecord | null> {
  const book = await readBookRecord(id);
  const job = await readPreprocessJob(id);
  if (!job) return book;
  // During a forced reparse, translation status/progress still describe the
  // live book; only preprocess describes the replacement attempt.
  if (book?.chapters.length) return { ...book, preprocess: job.state };
  return preparingBook(id, job);
}

async function uploadVersion(upload: UploadRecord): Promise<string | null> {
  try {
    const stat = await fs.stat(uploadFilePath(upload));
    return stat.isFile() ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : null;
  } catch (error) {
    if (missingFile(error)) return null;
    throw error;
  }
}

async function newPreprocessJob(upload: UploadRecord, force: boolean): Promise<PreprocessJob> {
  if (!isTranslatableExtension(upload.extension)) {
    throw new Error("Only EPUB, PDF, MOBI and AZW3 books can be translated right now");
  }
  const sourceVersion = await uploadVersion(upload);
  if (!sourceVersion) throw new Error("Upload not found");
  const extension = upload.extension.toLowerCase();
  const sourceType = extension === ".pdf" ? "pdf" : extension === ".epub" ? "epub" : "mobi";
  const now = new Date().toISOString();
  return {
    token: randomUUID(),
    force,
    storedName: upload.storedName,
    sourceVersion,
    sourceName: upload.name,
    sourceType,
    state: { stage: "queued", label: "等待解析原文…", progress: 0, startedAt: now, updatedAt: now },
  };
}

let preprocessingStartup: Promise<void> | undefined;

export function initializePreprocessing(): Promise<void> {
  return preprocessingStartup ??= recoverPreprocessing().catch((error) => {
    // Let a later request retry if recovery could not read the directory.
    preprocessingStartup = undefined;
    throw error;
  });
}

async function recoverPreprocessing(): Promise<void> {
  await fs.mkdir(preprocessWorkDir, { recursive: true });
  for (const entry of await fs.readdir(preprocessWorkDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const previousId = /^([a-f0-9]{12})\.previous$/.exec(entry.name)?.[1];
    const dir = path.join(preprocessWorkDir, entry.name);
    if (previousId) {
      // The presence of the live directory distinguishes a committed swap
      // from an interruption between the two renames.
      const live = await fs.lstat(bookDir(previousId)).catch((error) => {
        if (missingFile(error)) return null;
        throw error;
      });
      if (!live) {
        await fs.rename(dir, bookDir(previousId));
        continue;
      }
    } else if (!/^[a-f0-9]{12}-[a-f0-9-]{36}$/.test(entry.name)) {
      continue;
    }
    await fs.rm(dir, { recursive: true, force: true });
  }

  const uploads = new Map((await listUploads()).map((upload) => [upload.id, upload]));
  const jobs: Array<{ upload: UploadRecord; job: PreprocessJob }> = [];
  for (const entry of await fs.readdir(TRANSLATIONS_DIR, { withFileTypes: true })) {
    const id = entry.name;
    if (!entry.isDirectory() || !/^[a-f0-9]{12}$/.test(id)) continue;
    const upload = uploads.get(id);
    let job = await readPreprocessJob(id);
    if (!job) {
      // Old versions put their in-progress placeholder directly in book.json.
      const legacy = await readBookRecord(id);
      if (!legacy || legacy.chapters.length || !isPreprocessing(legacy.preprocess)) continue;
      if (!upload || !isTranslatableExtension(upload.extension)) {
        const now = new Date().toISOString();
        const label = "找不到原文文件，请重新上传";
        await writeJson(path.join(bookDir(id), "book.json"), {
          ...legacy, status: "error", updatedAt: now, message: label,
          preprocess: { ...legacy.preprocess, stage: "error", label, progress: 0, updatedAt: now },
        });
        continue;
      }
      job = await newPreprocessJob(upload, false);
    }
    if (!isPreprocessing(job.state)) continue;
    if (!upload || upload.storedName !== job.storedName || (await uploadVersion(upload)) !== job.sourceVersion) {
      job.state = stateForJob(job, "error", "原文文件已丢失或更改，请检查后重试");
    } else if (job.force && job.state.stage !== "queued") {
      job.state = stateForJob(job, "error", "重新解析已中断，原有译本已保留，请重试");
    } else {
      job.state = stateForJob(job, "queued", "等待解析原文…");
      jobs.push({ upload, job });
    }
    await writePreprocessJob(id, job);
  }
  jobs.sort((a, b) => a.job.state.startedAt.localeCompare(b.job.state.startedAt));
  for (const { upload, job } of jobs) schedulePreprocessing(upload, job);
}

// Serial extraction bounds both parser memory and staged writes across all
// book IDs. Webhook delivery does not occupy the extraction slot.
let preprocessTail: Promise<unknown> = Promise.resolve();

function trackTranslation(id: string, result: Promise<BookRecord>, preprocessing?: Promise<BookRecord>): TranslationFlight {
  const flight: TranslationFlight = { result, preprocessing };
  inFlight.set(id, flight);
  const cleanup = () => {
    if (inFlight.get(id) === flight) inFlight.delete(id);
  };
  void result.then(cleanup, cleanup);
  return flight;
}

function schedulePreprocessing(upload: UploadRecord, job: PreprocessJob): TranslationFlight {
  const processing = preprocessTail.then(() => preprocessBook(upload, job));
  preprocessTail = processing.catch(() => undefined);
  return trackTranslation(upload.id, processing.then(dispatchPreparedTranslation), processing);
}

async function dispatchPreparedTranslation(book: BookRecord): Promise<BookRecord> {
  const batch = book.currentBatch ?? [];
  if (!autoDispatchBatches() || batch.length === 0) return book;
  const flight = inFlight.get(book.id);
  const notified = await notifyTranslationBatch(book, batch).catch((error) => {
    console.error("[webhook] book.translate_requested", error);
    return false;
  });
  if (notified) return book;
  return withBookLock(book.id, async () => {
    const current = await readBookRecord(book.id);
    if (!current || inFlight.get(book.id) !== flight || current.updatedAt !== book.updatedAt) return book;
    return markTranslationNotifyError(
      current,
      isWebhookConfigured()
        ? "通知大模型翻译失败，请检查 Webhook 后重试"
        : "未配置翻译 Webhook（LIBREGET_NOTIFY_WEBHOOK）",
    );
  });
}

async function resumeTranslation(book: BookRecord): Promise<BookRecord> {
  const pending = pendingChapterIndexes(book);
  if (pending.length === 0) {
    book.status = "done";
    book.progress = 100;
    book.currentBatch = [];
    book.message = "翻译完成";
    await writeTocAndReadme(book);
  } else {
    const active = (book.currentBatch ?? []).filter((index) => pending.includes(index));
    book.status = "translating";
    book.currentBatch = active.length ? active : pickBatch(book);
    book.progress = Math.min(94, Math.round((book.translatedDocuments / (book.chapters.length || 1)) * 94));
    book.message = autoDispatchBatches()
      ? `已通知大模型继续翻译（${book.translatedDocuments}/${book.chapters.length} 章）…`
      : `等待大模型通过 MCP 继续翻译（${book.translatedDocuments}/${book.chapters.length} 章）…`;
  }
  book.updatedAt = new Date().toISOString();
  await writeJson(path.join(bookDir(book.id), "book.json"), book);
  return book;
}

/** Resolve when the background job has been recorded, without waiting for parsing. */
export async function queueBookTranslation(
  idOrName: string,
  options: { force?: boolean } = {},
): Promise<{ result: Promise<BookRecord> }> {
  await initializePreprocessing();
  const upload = await resolveUpload(idOrName);
  if (!upload) throw new Error("Upload not found");
  const id = upload.id;
  return withBookLock(id, async () => {
    const current = inFlight.get(id);
    if (current) return current;
    if (!(await uploadVersion(upload))) throw new Error("Upload not found");
    cancelledBookIds.delete(id);
    const existing = await readBookRecord(id);
    if (!options.force && existing?.status === "done") return { result: Promise.resolve(existing) };
    if (!options.force && existing && existing.totalDocuments > 0) {
      const resumed = await resumeTranslation(existing);
      return trackTranslation(id, Promise.resolve(resumed).then(dispatchPreparedTranslation));
    }
    const job = await newPreprocessJob(upload, Boolean(options.force));
    await writePreprocessJob(id, job);
    return schedulePreprocessing(upload, job);
  });
}

export async function translateBook(idOrName: string, options: { force?: boolean } = {}): Promise<BookRecord> {
  return (await queueBookTranslation(idOrName, options)).result;
}

class StalePreprocessJobError extends Error {}

async function assertCurrentPreprocessJob(id: string, job: PreprocessJob): Promise<void> {
  if ((await readPreprocessJob(id))?.token !== job.token) {
    throw new StalePreprocessJobError("Preprocessing cancelled: book was deleted or replaced");
  }
}

async function publishPreprocessedBook(upload: UploadRecord, job: PreprocessJob, targetDir: string): Promise<void> {
  const id = upload.id;
  await withBookLock(id, async () => {
    await assertCurrentPreprocessJob(id, job);
    if ((await uploadVersion(upload)) !== job.sourceVersion) throw new Error("Source upload was removed or changed");

    const liveDir = bookDir(id);
    const previous = preprocessPreviousDir(id);
    await fs.rm(previous, { recursive: true, force: true });
    await fs.rename(liveDir, previous);
    try {
      await fs.rename(targetDir, liveDir);
    } catch (error) {
      await fs.rename(previous, liveDir);
      throw error;
    }
    await fs.rm(previous, { recursive: true, force: true }).catch((error) => {
      console.error("[translate] could not clean up previous book", id, error);
    });
  });
}

async function preprocessBook(upload: UploadRecord, job: PreprocessJob): Promise<BookRecord> {
  const id = upload.id;
  const sourceType = job.sourceType;
  const preparing = preparingBook(id, job);
  const targetDir = path.join(preprocessWorkDir, `${id}-${job.token}`);
  let lastPreprocessWrite = 0;
  let lastPreprocessStage = "";
  const reportPreprocess: ExtractProgress = async (update) => {
    const nowMs = Date.now();
    if (update.stage === lastPreprocessStage && nowMs - lastPreprocessWrite < 250) return;
    lastPreprocessWrite = nowMs;
    lastPreprocessStage = update.stage;
    const progress = Math.max(0, Math.min(100, Math.round(update.progress)));
    await withBookLock(id, async () => {
      await assertCurrentPreprocessJob(id, job);
      job.state = stateForJob(job, update.stage, update.label, progress);
      await writePreprocessJob(id, job);
    });
  };

  try {
    await reportPreprocess({
      stage: "reading",
      label: `正在读取 ${sourceType.toUpperCase()} 文件…`,
      progress: 5,
    });
    if ((await uploadVersion(upload)) !== job.sourceVersion) throw new Error("Source upload was removed or changed");
    const extracted = await extractBook(upload, reportPreprocess);
    if (extracted.documents.length === 0) {
      throw new Error(
        sourceType === "pdf"
          ? "PDF 中没有可提取的文本（可能是扫描版）"
          : sourceType === "mobi"
            ? "MOBI 中没有可翻译的章节"
            : "EPUB 中没有可翻译的章节",
      );
    }

    await fs.mkdir(path.join(targetDir, "chapters"), { recursive: true });
    await fs.mkdir(path.join(targetDir, "source"), { recursive: true });
    await fs.mkdir(path.join(targetDir, "images"), { recursive: true });
    const extractedImages = extracted.images ?? [];
    await reportPreprocess({
      stage: "writing",
      label: `正在写入图片与章节（0/${extractedImages.length + extracted.documents.length}）…`,
      progress: 82,
    });
    for (let imageIndex = 0; imageIndex < extractedImages.length; imageIndex += 1) {
      const image = extractedImages[imageIndex];
      await fs.writeFile(path.join(targetDir, "images", image.id), image.data);
      if (
        (imageIndex + 1) % 10 === 0 ||
        imageIndex + 1 === extractedImages.length
      ) {
        await reportPreprocess({
          stage: "writing",
          label: `正在写入图片（${imageIndex + 1}/${extractedImages.length}）…`,
          progress: 82 + Math.round(((imageIndex + 1) / extractedImages.length) * 6),
        });
      }
    }

    const chapters: ChapterRecord[] = [];
    for (let docIndex = 0; docIndex < extracted.documents.length; docIndex += 1) {
      const doc = extracted.documents[docIndex];
      if (
        docIndex % 5 === 0 ||
        docIndex + 1 === extracted.documents.length
      ) {
        await reportPreprocess({
          stage: "writing",
          label: `正在写入章节（${docIndex + 1}/${extracted.documents.length}）…`,
          progress: 88 + Math.round(((docIndex + 1) / extracted.documents.length) * 7),
        });
      }
      const chapterId = String(docIndex + 1).padStart(4, "0");
      const sourceFile = `source/${chapterId}.md`;
      await fs.writeFile(path.join(targetDir, sourceFile), sourceMarkdownFromDoc(doc), "utf8");
      const headingText = doc.blocks.find((block) => block.kind === "heading")?.text;
      const firstText = doc.blocks[0]?.text ?? `Chapter ${docIndex + 1}`;
      let sourceTitle = (headingText || doc.tocTitle || firstText)
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 120);
      if (!headingText && doc.pageNumber) {
        sourceTitle = `第 ${doc.pageNumber} 页 · ${sourceTitle}`.slice(0, 120);
      }
      if (doc.parts && doc.parts > 1) {
        sourceTitle = `${sourceTitle} (${doc.part}/${doc.parts})`.slice(0, 140);
      }
      chapters.push({
        id: chapterId,
        index: docIndex + 1,
        title: sourceTitle || `Chapter ${docIndex + 1}`,
        sourceTitle,
        sourceFile,
        file: `chapters/${chapterId}.md`,
        charCount: 0,
        status: "pending",
      });
    }

    let pdfLayout: PdfLayout | undefined;
    if (extracted.layout) {
      const chapterMap: Record<string, PdfLayoutChapterBlock[]> = {};
      for (let docIndex = 0; docIndex < extracted.documents.length; docIndex += 1) {
        const doc = extracted.documents[docIndex];
        const chapterId = String(docIndex + 1).padStart(4, "0");
        chapterMap[chapterId] = doc.blocks
          .filter((block) => block.kind !== "image" && block.layoutBlockId)
          .map((block) => ({
            blockId: block.layoutBlockId as string,
            part: block.layoutPart ?? 0,
            parts: block.layoutParts ?? 1,
          }));
      }
      pdfLayout = { ...extracted.layout, chapters: chapterMap };
      await writeJson(path.join(targetDir, "layout.json"), pdfLayout);
    }

    let coverFile: string | undefined;
    let coverMime: string | undefined;
    if (extracted.cover) {
      coverFile = `cover.${extracted.cover.ext}`;
      coverMime = extracted.cover.mime;
      await fs.writeFile(path.join(targetDir, coverFile), extracted.cover.data);
    }

    await reportPreprocess({
      stage: "toc",
      label: "正在生成目录与简介…",
      progress: 97,
    });

    const title = extracted.title || fallbackTitle;
    const parsedAt = new Date().toISOString();
    const initial: BookRecord = {
      ...preparing,
      title,
      titleZh: title,
      author: extracted.author,
      sourceLang: extracted.language,
      coverFile,
      coverMime,
      ...(pdfLayout
        ? { pdfLayout: true, pdfPageCount: pdfLayout.pageCount }
        : {}),
      status: "translating",
      progress: 0,
      message: autoDispatchBatches()
        ? `已通知大模型翻译（0/${chapters.length} 章）…`
        : `等待大模型通过 MCP 翻译（0/${chapters.length} 章）…`,
      preprocess: {
        stage: "done",
        label: `原文解析完成（${chapters.length} 章${extractedImages.length ? `、${extractedImages.length} 张图片` : ""}）`,
        progress: 100,
        startedAt: job.state.startedAt,
        updatedAt: parsedAt,
      },
      totalDocuments: chapters.length,
      translatedDocuments: 0,
      updatedAt: parsedAt,
      chapters,
    };
    initial.currentBatch = pickBatch(initial);
    await writeTocAndReadme(initial, targetDir);
    await writeJson(path.join(targetDir, "book.json"), initial);
    await publishPreprocessedBook(upload, job, targetDir);
    return initial;
  } catch (error) {
    if (error instanceof StalePreprocessJobError) throw error;
    const rawMessage = error instanceof Error ? error.message : String(error);
    const message = friendlyPreprocessError(sourceType, rawMessage);
    const failed = await withBookLock(id, async () => {
      if ((await readPreprocessJob(id))?.token !== job.token) return false;
      job.state = stateForJob(job, "error", message);
      await writePreprocessJob(id, job);
      return true;
    });
    if (failed) {
      console.error("[translate] preprocess failed", id, error);
      void notifyWebhook("book.failed", {
        bookId: id, uploadId: upload.id, title: preparing.title, sourceType, error: message,
      }).catch((notifyError) => console.error("[webhook] book.failed", notifyError));
    }
    throw error;
  } finally {
    await fs.rm(targetDir, { recursive: true, force: true }).catch((error) => {
      console.error("[translate] could not clean up staging directory", id, error);
    });
  }
}

/* ------------------------------------------------------------------ */
/* Virtual filesystem                                                  */
/* ------------------------------------------------------------------ */

const VFS_ROOT = "/library";

function normalizeVfsPath(input: string): string {
  const raw = String(input || VFS_ROOT).trim() || VFS_ROOT;
  const cleaned = path.posix.normalize(raw.startsWith("/") ? raw : `/${raw}`);
  if (cleaned === "/" || cleaned === VFS_ROOT) return VFS_ROOT;
  if (!cleaned.startsWith(`${VFS_ROOT}/`)) {
    throw new Error("Path must be inside /library");
  }
  return cleaned.replace(/\/+$/, "");
}

export async function listVfs(inputPath = VFS_ROOT): Promise<{
  path: string;
  entries: VfsEntry[];
}> {
  const vfsPath = normalizeVfsPath(inputPath);
  const parts = vfsPath.split("/").filter(Boolean); // ["library", ...]
  const segments = parts.slice(1);

  if (segments.length === 0) {
    const books = await listBooks();
    return {
      path: VFS_ROOT,
      entries: books.map((book) => ({
        name: book.id,
        displayName: `${book.titleZh}（${book.status === "done" ? `${book.chapters.length} 章` : book.status === "translating" ? `翻译中 ${book.progress}%` : "翻译失败"}）`,
        path: `${VFS_ROOT}/${book.id}`,
        type: "directory",
        bookId: book.id,
      })),
    };
  }

  if (segments.length === 1) {
    const bookId = validateBookId(segments[0]);
    const book = await readBookRecord(bookId);
    if (!book) throw new Error("Book not found");
    let imageNames: string[] = [];
    try {
      imageNames = (await fs.readdir(path.join(bookDir(bookId), "images"))).filter((name) =>
        Boolean(IMAGE_MIME_BY_EXT[path.extname(name).toLowerCase()]),
      );
    } catch {
      imageNames = [];
    }
    const hasPdfTranslations = await fs
      .access(pdfTranslationsPath(bookId))
      .then(() => true)
      .catch(() => false);
    const hasGlossary = await fs
      .access(glossaryPath(bookId))
      .then(() => true)
      .catch(() => false);
    const entries: VfsEntry[] = [
      {
        name: "chapters",
        displayName: `章节（${book.chapters.length}）`,
        path: `${VFS_ROOT}/${bookId}/chapters`,
        type: "directory",
        bookId,
      },
      {
        name: "source",
        displayName: `原文（${book.chapters.length}）`,
        path: `${VFS_ROOT}/${bookId}/source`,
        type: "directory",
        bookId,
      },
      ...(imageNames.length > 0
        ? [
            {
              name: "images",
              displayName: `图片（${imageNames.length}）`,
              path: `${VFS_ROOT}/${bookId}/images`,
              type: "directory" as const,
              bookId,
            },
          ]
        : []),
      {
        name: "toc.md",
        displayName: "目录.md",
        path: `${VFS_ROOT}/${bookId}/toc.md`,
        type: "file",
        mime: "text/markdown; charset=utf-8",
        bookId,
      },
      {
        name: "README.md",
        displayName: "简介.md",
        path: `${VFS_ROOT}/${bookId}/README.md`,
        type: "file",
        mime: "text/markdown; charset=utf-8",
        bookId,
      },
      {
        name: "book.json",
        displayName: "book.json",
        path: `${VFS_ROOT}/${bookId}/book.json`,
        type: "file",
        mime: "application/json; charset=utf-8",
        bookId,
      },
      ...(hasGlossary
        ? [
            {
              name: "glossary.json",
              displayName: "术语表.json",
              path: `${VFS_ROOT}/${bookId}/glossary.json`,
              type: "file" as const,
              mime: "application/json; charset=utf-8",
              bookId,
            },
          ]
        : []),
      ...(book.pdfLayout
        ? [
            {
              name: "layout.json",
              displayName: "PDF 版式数据.json",
              path: `${VFS_ROOT}/${bookId}/layout.json`,
              type: "file" as const,
              mime: "application/json; charset=utf-8",
              bookId,
            },
          ]
        : []),
      ...(book.sourceType === "pdf" && hasPdfTranslations
        ? [
            {
              name: "pdf-translations.json",
              displayName: "PDF 译文块.json",
              path: `${VFS_ROOT}/${bookId}/pdf-translations.json`,
              type: "file" as const,
              mime: "application/json; charset=utf-8",
              bookId,
            },
          ]
        : []),
      ...(book.translatedPdfFile
        ? [
            {
              name: book.translatedPdfFile,
              displayName: "版式译文.pdf",
              path: `${VFS_ROOT}/${bookId}/${book.translatedPdfFile}`,
              type: "file" as const,
              mime: "application/pdf",
              bookId,
            },
          ]
        : []),
    ];
    return { path: vfsPath, entries };
  }

  if (segments.length === 2 && segments[1] === "images") {
    const bookId = validateBookId(segments[0]);
    const book = await readBookRecord(bookId);
    if (!book) throw new Error("Book not found");
    const imageNames = await fs
      .readdir(path.join(bookDir(bookId), "images"))
      .catch(() => [] as string[]);
    const entries: VfsEntry[] = [];
    for (const name of imageNames.sort()) {
      const mime = IMAGE_MIME_BY_EXT[path.extname(name).toLowerCase()];
      if (!mime) continue;
      const stat = await fs.stat(path.join(bookDir(bookId), "images", name)).catch(() => null);
      entries.push({
        name,
        displayName: name,
        path: `${VFS_ROOT}/${bookId}/images/${name}`,
        type: "file",
        size: stat?.size,
        mime,
        bookId,
      });
    }
    return { path: vfsPath, entries };
  }

  if (segments.length === 2 && segments[1] === "chapters") {
    const bookId = validateBookId(segments[0]);
    const book = await readBookRecord(bookId);
    if (!book) throw new Error("Book not found");
    return {
      path: vfsPath,
      entries: book.chapters.map((chapter) => ({
        name: `${chapter.id}.md`,
        displayName: `${chapter.title}.md`,
        path: `${VFS_ROOT}/${bookId}/chapters/${chapter.id}.md`,
        type: "file",
        size: chapter.charCount,
        mime: "text/markdown; charset=utf-8",
        bookId,
        chapterId: chapter.id,
      })),
    };
  }

  if (segments.length === 2 && segments[1] === "source") {
    const bookId = validateBookId(segments[0]);
    const book = await readBookRecord(bookId);
    if (!book) throw new Error("Book not found");
    return {
      path: vfsPath,
      entries: book.chapters.map((chapter) => ({
        name: `${chapter.id}.md`,
        displayName: `${chapter.sourceTitle || chapter.title}.md`,
        path: `${VFS_ROOT}/${bookId}/source/${chapter.id}.md`,
        type: "file",
        mime: "text/markdown; charset=utf-8",
        bookId,
        chapterId: chapter.id,
      })),
    };
  }

  throw new Error("Not a directory");
}

export async function readVfsFile(inputPath: string): Promise<{
  path: string;
  name: string;
  displayName: string;
  mime: string;
  content: string;
  bookId: string;
  chapterId?: string;
  chapterTitle?: string;
}> {
  const vfsPath = normalizeVfsPath(inputPath);
  const segments = vfsPath.split("/").filter(Boolean).slice(1);
  if (segments.length < 2) throw new Error("Not a file path");
  const bookId = validateBookId(segments[0]);
  const book = await readBookRecord(bookId);
  if (!book) throw new Error("Book not found");

  if (
    segments.length === 2 &&
    ["toc.md", "README.md", "book.json", "layout.json", "pdf-translations.json", "glossary.json"].includes(
      segments[1],
    )
  ) {
    const fileName = segments[1];
    const content = await fs.readFile(path.join(bookDir(bookId), fileName), "utf8");
    const displayNames: Record<string, string> = {
      "toc.md": "目录.md",
      "README.md": "简介.md",
      "book.json": "book.json",
      "layout.json": "PDF 版式数据.json",
      "pdf-translations.json": "PDF 译文块.json",
      "glossary.json": "术语表.json",
    };
    return {
      path: vfsPath,
      name: fileName,
      displayName: displayNames[fileName] ?? fileName,
      mime:
        fileName.endsWith(".json")
          ? "application/json; charset=utf-8"
          : "text/markdown; charset=utf-8",
      content,
      bookId,
    };
  }

  if (segments.length === 3 && segments[1] === "chapters") {
    const match = /^(\d+)\.md$/.exec(segments[2]);
    if (!match) throw new Error("Chapter not found");
    const chapterId = match[1].padStart(4, "0");
    const chapter = book.chapters.find((c) => c.id === chapterId);
    if (!chapter) throw new Error("Chapter not found");
    const relative = chapterRelativePath(chapter, "chapters");
    const content = relative ? await readTextFileWithin(bookDir(bookId), relative) : null;
    if (content === null) throw new Error("Chapter not found");
    return {
      path: vfsPath,
      name: `${chapter.id}.md`,
      displayName: `${chapter.title}.md`,
      mime: "text/markdown; charset=utf-8",
      content,
      bookId,
      chapterId: chapter.id,
      chapterTitle: chapter.title,
    };
  }

  if (segments.length === 3 && segments[1] === "source") {
    const match = /^(\d+)\.md$/.exec(segments[2]);
    if (!match) throw new Error("Source chapter not found");
    const chapterId = match[1].padStart(4, "0");
    const chapter = book.chapters.find((c) => c.id === chapterId);
    if (!chapter) throw new Error("Source chapter not found");
    const sourceFile = chapter.sourceFile || `source/${chapter.id}.md`;
    const content = await fs.readFile(path.join(bookDir(bookId), sourceFile), "utf8");
    return {
      path: vfsPath,
      name: `${chapter.id}.md`,
      displayName: `${chapter.sourceTitle || chapter.title}.md`,
      mime: "text/markdown; charset=utf-8",
      content,
      bookId,
      chapterId: chapter.id,
      chapterTitle: chapter.sourceTitle || chapter.title,
    };
  }

  throw new Error("File not found");
}
