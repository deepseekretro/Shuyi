import { normalizeRelativePath, readTextFileWithin } from "@/lib/archive-files";
import type { ChapterRecord } from "@/lib/translations";

export function chapterRelativePath(chapter: ChapterRecord, kind: "chapters" | "source"): string | null {
  const raw = kind === "chapters" ? chapter.file : chapter.sourceFile;
  const normalized = raw ? normalizeRelativePath(raw) : null;
  if (normalized?.startsWith(`${kind}/`)) return normalized;
  if (/^[a-zA-Z0-9_-]+$/.test(chapter.id)) return `${kind}/${chapter.id}.md`;
  return null;
}

export async function readTranslatedChapter(bookDir: string, chapter: ChapterRecord): Promise<string | null> {
  const file = chapterRelativePath(chapter, "chapters");
  const raw = file ? await readTextFileWithin(bookDir, file) : null;
  const content = raw?.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trimEnd();
  return content || null;
}

export function chaptersInReadingOrder(chapters: ChapterRecord[]): ChapterRecord[] {
  return [...chapters].sort((a, b) => a.index - b.index || a.id.localeCompare(b.id));
}
