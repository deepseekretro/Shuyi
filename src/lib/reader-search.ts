export const BOOK_SEARCH_QUERY_LIMIT = 120;
export const BOOK_SEARCH_RESULT_LIMIT = 50;

export interface BookSearchHit {
  chapterId: string;
  chapterIndex: number;
  chapterTitle: string;
  line: number;
  offset: number;
  before: string;
  match: string;
  after: string;
}

export interface BookSearchResponse {
  hits: BookSearchHit[];
  truncated: boolean;
}

// Use the reader's Markdown subset so hit offsets refer to rendered text,
// including link labels and image captions, rather than link destinations.
export function splitReaderLines(content: string): string[] {
  return content.replace(/^\uFEFF/, "").split(/\r\n?|\n/);
}

export const READER_IMAGE = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)\s*$/;

export function readerLinks(text: string) {
  return text.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g);
}

export function readerSearchText(rawLine: string): string {
  const line = rawLine.trimEnd();
  const image = READER_IMAGE.exec(line.trim());
  if (image) return image[1];
  const text = line.replace(/^(?:#{1,3}|>|-) /, "");
  let visible = "";
  let end = 0;
  for (const match of readerLinks(text)) {
    visible += text.slice(end, match.index) + match[1];
    end = match.index + match[0].length;
  }
  return visible + text.slice(end);
}
