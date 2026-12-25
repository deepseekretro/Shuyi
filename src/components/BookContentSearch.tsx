import { useEffect, useState } from "react";
import { Search, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { BOOK_SEARCH_QUERY_LIMIT, type BookSearchHit, type BookSearchResponse } from "@/lib/reader-search";

export default function BookContentSearch({ bookId, fill, onSelect }: {
  bookId: string;
  fill: boolean;
  onSelect: (hit: BookSearchHit) => void;
}) {
  const [input, setInput] = useState("");
  const [composing, setComposing] = useState(false);
  const [response, setResponse] = useState<{ query: string; bookId: string; data: BookSearchResponse | null }>();
  const query = composing ? "" : input.trim();
  const result = response?.query === query && response.bookId === bookId ? response : undefined;

  useEffect(() => {
    if (!query) {
      setResponse(undefined);
      return;
    }
    const controller = new AbortController();
    const timeout = window.setTimeout(async () => {
      const url = `/api/books/${encodeURIComponent(bookId)}/search?${new URLSearchParams({ q: query })}`;
      try {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data: BookSearchResponse = await response.json();
        if (!controller.signal.aborted) setResponse({ query, bookId, data });
      } catch {
        if (!controller.signal.aborted) setResponse({ query, bookId, data: null });
      }
    }, 250);
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [bookId, query]);

  const data = result?.data;
  return (
    <div className={cn("flex min-h-0 flex-col gap-1 px-0.5", fill && "flex-1")}>
      <div className="relative flex shrink-0 items-center">
        <Search className="pointer-events-none absolute left-3 size-3.5 text-muted-foreground lg:left-2.5 lg:size-3" aria-hidden="true" />
        <input
          type="text"
          autoFocus
          value={input}
          maxLength={BOOK_SEARCH_QUERY_LIMIT}
          onChange={(event) => setInput(event.target.value)}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={(event) => {
            setInput(event.currentTarget.value);
            setComposing(false);
          }}
          placeholder="输入关键词搜索本书译文"
          aria-label="搜索本书正文"
          className="h-10 w-full rounded-lg border border-border/80 bg-card/80 pr-11 pl-9 text-xs text-foreground outline-none focus:border-ring focus:ring-2 focus:ring-ring/20 lg:h-8 lg:pr-8 lg:pl-7 lg:text-[11px]"
        />
        {input ? (
          <button type="button" onClick={() => setInput("")} aria-label="清除正文搜索" className="absolute right-0 inline-flex size-10 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted lg:size-7">
            <X className="size-4 lg:size-3.5" />
          </button>
        ) : null}
      </div>
      <p className="shrink-0 px-1 text-[10px] text-muted-foreground" role="status">
        {!query ? "搜索范围：本书已保存的章节译文"
          : !result ? "正在搜索正文…"
            : !data ? "正文搜索失败，请稍后重试。"
              : !data.hits.length ? "正文中没有匹配的内容。"
                : data.truncated ? `显示前 ${data.hits.length} 条匹配，请缩小搜索范围。`
                  : `找到 ${data.hits.length} 条匹配`}
      </p>
      <ul className={cn("vfs-scroll space-y-1 overflow-y-auto", fill ? "min-h-0 flex-1" : "max-h-[min(55vh,520px)]")}>
        {data?.hits.map((hit) => (
          <li key={`${hit.chapterId}:${hit.line}:${hit.offset}`}>
            <button type="button" onClick={() => onSelect(hit)} className="touch-target w-full cursor-pointer rounded-md px-2 py-1 text-left hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring">
              <span className="block break-words text-[11px] font-semibold text-foreground">{hit.chapterIndex}. {hit.chapterTitle}</span>
              <span className="block break-words text-[11px] leading-relaxed text-muted-foreground">
                {hit.before}<mark className="rounded-sm bg-amber-200 text-amber-950">{hit.match}</mark>{hit.after}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
