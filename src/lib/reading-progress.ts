import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export const TRANSLATIONS_DIR =
  process.env.LIBREGET_TRANSLATION_DIR || path.resolve(process.cwd(), "translations");

export type ReadingProgressKind = "chapter" | "pdf";

export interface ReadingProgress {
  bookId: string;
  kind: ReadingProgressKind;
  chapterId?: string;
  chapterIndex?: number;
  chapterTitle?: string;
  /** 0..1 scroll position inside the current chapter. */
  scrollRatio?: number;
  page?: number;
  pageCount?: number;
  variant?: "original" | "translated";
  /** Overall book progress, 0..100. */
  percent: number;
  updatedAt: string;
}

export type ReadingProgressInput = Omit<ReadingProgress, "bookId" | "updatedAt"> & {
  updatedAt?: string;
};

export class ReadingProgressError extends Error {
  code: "INVALID_BOOK_ID" | "BOOK_NOT_FOUND" | "INVALID_PROGRESS";

  constructor(code: ReadingProgressError["code"], message: string) {
    super(message);
    this.name = "ReadingProgressError";
    this.code = code;
  }
}

function validateBookId(id: string): string {
  if (!/^[a-f0-9]{12}$/i.test(id)) {
    throw new ReadingProgressError("INVALID_BOOK_ID", "Invalid book id");
  }
  return id.toLowerCase();
}

function progressPath(bookId: string): string {
  return path.join(TRANSLATIONS_DIR, bookId, "reading-progress.json");
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function normalizeProgress(bookId: string, input: ReadingProgressInput): ReadingProgress {
  if (!input || typeof input !== "object") {
    throw new ReadingProgressError("INVALID_PROGRESS", "Invalid reading progress payload");
  }
  const kind = input.kind;
  if (kind !== "chapter" && kind !== "pdf") {
    throw new ReadingProgressError("INVALID_PROGRESS", "kind must be 'chapter' or 'pdf'");
  }
  const rawPercent = Number(input.percent);
  const percent = Number.isFinite(rawPercent) ? round(clamp(rawPercent, 0, 100)) : 0;
  const updatedAt = new Date().toISOString();

  if (kind === "chapter") {
    const chapterId =
      typeof input.chapterId === "string" ? input.chapterId.trim().slice(0, 200) : "";
    if (!chapterId) {
      throw new ReadingProgressError("INVALID_PROGRESS", "chapterId is required for chapter progress");
    }
    const rawIndex = Number(input.chapterIndex);
    const chapterIndex =
      Number.isFinite(rawIndex) && rawIndex >= 0 ? Math.floor(rawIndex) : 0;
    const rawRatio = Number(input.scrollRatio);
    const scrollRatio = Number.isFinite(rawRatio) ? round(clamp(rawRatio, 0, 1), 4) : 0;
    const chapterTitle =
      typeof input.chapterTitle === "string"
        ? input.chapterTitle.trim().slice(0, 500)
        : undefined;
    return {
      bookId,
      kind,
      chapterId,
      chapterIndex,
      ...(chapterTitle ? { chapterTitle } : {}),
      scrollRatio,
      percent,
      updatedAt,
    };
  }

  const rawPage = Number(input.page);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
  const rawPageCount = Number(input.pageCount);
  const pageCount =
    Number.isFinite(rawPageCount) && rawPageCount >= 0 ? Math.floor(rawPageCount) : 0;
  const variant = input.variant === "original" ? "original" : "translated";
  return {
    bookId,
    kind,
    page: pageCount > 0 ? Math.min(page, pageCount) : page,
    pageCount,
    variant,
    percent,
    updatedAt,
  };
}

const progressLocks = new Map<string, Promise<unknown>>();

async function withProgressLock<T>(bookId: string, task: () => Promise<T>): Promise<T> {
  const previous = progressLocks.get(bookId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(task);
  const tail = run.catch(() => undefined);
  progressLocks.set(bookId, tail);
  try {
    return await run;
  } finally {
    if (progressLocks.get(bookId) === tail) progressLocks.delete(bookId);
  }
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), "utf8");
  await fs.rename(tmpPath, filePath);
}

export async function getReadingProgress(bookId: string): Promise<ReadingProgress | null> {
  let safeId: string;
  try {
    safeId = validateBookId(bookId);
  } catch {
    return null;
  }
  try {
    const raw = await fs.readFile(progressPath(safeId), "utf8");
    const parsed = JSON.parse(raw) as ReadingProgress;
    if (!parsed || (parsed.kind !== "chapter" && parsed.kind !== "pdf")) return null;
    return {
      ...parsed,
      bookId: safeId,
      percent: Number.isFinite(Number(parsed.percent))
        ? round(clamp(Number(parsed.percent), 0, 100))
        : 0,
    };
  } catch {
    return null;
  }
}

export async function saveReadingProgress(
  bookId: string,
  input: ReadingProgressInput,
): Promise<ReadingProgress> {
  const safeId = validateBookId(bookId);
  try {
    await fs.access(path.join(TRANSLATIONS_DIR, safeId, "book.json"));
  } catch {
    throw new ReadingProgressError("BOOK_NOT_FOUND", "Book not found");
  }
  const progress = normalizeProgress(safeId, input);
  await withProgressLock(safeId, async () => {
    await writeJsonAtomic(progressPath(safeId), progress);
  });
  return progress;
}

export async function listReadingProgress(): Promise<Record<string, ReadingProgress>> {
  await fs.mkdir(TRANSLATIONS_DIR, { recursive: true });
  let entries: string[] = [];
  try {
    entries = await fs.readdir(TRANSLATIONS_DIR);
  } catch {
    return {};
  }
  const result: Record<string, ReadingProgress> = {};
  await Promise.all(
    entries
      .filter((entry) => /^[a-f0-9]{12}$/i.test(entry))
      .map(async (entry) => {
        const progress = await getReadingProgress(entry);
        if (progress) result[entry.toLowerCase()] = progress;
      }),
  );
  return result;
}

export async function deleteReadingProgress(bookId: string): Promise<void> {
  let safeId: string;
  try {
    safeId = validateBookId(bookId);
  } catch {
    return;
  }
  await withProgressLock(safeId, async () => {
    await fs.rm(progressPath(safeId), { force: true });
  });
}
