import path from "node:path";
import { chaptersInReadingOrder, readTranslatedChapter } from "@/lib/book-chapters";
import { TRANSLATIONS_DIR, type BookRecord } from "@/lib/translations";
import {
  BOOK_SEARCH_RESULT_LIMIT,
  readerSearchText,
  splitReaderLines,
  type BookSearchResponse,
} from "@/lib/reader-search";

const SNIPPET_CONTEXT = 42;

export async function searchTranslatedBook(book: BookRecord, query: string, signal?: AbortSignal): Promise<BookSearchResponse> {
  const hits: BookSearchResponse["hits"] = [];
  if (!query) return { hits, truncated: false };
  const literal = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  const bookDir = path.join(TRANSLATIONS_DIR, book.id);
  for (const chapter of chaptersInReadingOrder(book.chapters)) {
    signal?.throwIfAborted();
    const content = await readTranslatedChapter(bookDir, chapter);
    if (!content) continue;
    for (const [line, rawLine] of splitReaderLines(content).entries()) {
      signal?.throwIfAborted();
      const text = readerSearchText(rawLine);
      for (const found of text.matchAll(literal)) {
        if (hits.length === BOOK_SEARCH_RESULT_LIMIT) return { hits, truncated: true };
        const offset = found.index;
        const match = found[0];
        const end = offset + match.length;
        const startContext = Math.max(0, offset - SNIPPET_CONTEXT);
        const endContext = Math.min(text.length, end + SNIPPET_CONTEXT);
        // Snippet boundaries are measured in UTF-16 like DOM offsets, but avoid
        // returning half of a supplementary character at the edge.
        const before = text.slice(startContext, offset).replace(/^[\udc00-\udfff]/, "");
        const after = text.slice(end, endContext).replace(/[\ud800-\udbff]$/, "");
        hits.push({
          chapterId: chapter.id,
          chapterIndex: chapter.index,
          chapterTitle: chapter.title,
          line,
          offset,
          before: `${startContext > 0 ? "…" : ""}${before}`,
          match,
          after: `${after}${endContext < text.length ? "…" : ""}`,
        });
      }
    }
  }
  return { hits, truncated: false };
}
