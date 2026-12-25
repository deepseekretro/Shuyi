"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  BookMarked,
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FileAudio,
  FileText,
  FileVideo,
  Film,
  FolderOpen,
  HelpCircle,
  Image as ImageIcon,
  Keyboard,
  Languages,
  ListTree,
  Loader2,
  Maximize2,
  Menu,
  Minimize2,
  Minus,
  Plus,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  Trash2,
  Type,
  Upload,
  X,
} from "lucide-react";

import BookContentSearch from "@/components/BookContentSearch";
import PdfReader, {
  type PdfReaderHandle,
  type PdfVariant,
} from "@/components/PdfReader";
import { ChapterEditor } from "@/components/ChapterEditor";
import { Button } from "@/components/ui/button";
import { CodeBlock } from "@/components/ui/code-block";
import { HaloBadge } from "@/components/ui/halo-badge";
import { HaloButton } from "@/components/ui/halo-button";
import { HaloProgress } from "@/components/ui/halo-progress";
import { PolishedToaster, showPolishedToast } from "@/components/ui/halo-toast";
import { cn } from "@/lib/utils";
import { api, ApiError } from "@/lib/client-api";
import type { GlossaryConflict, GlossaryEntry } from "@/lib/translations";
import {
  READER_IMAGE,
  readerLinks,
  readerSearchText,
  splitReaderLines,
  type BookSearchHit,
} from "@/lib/reader-search";
import {
  createUploadMeter,
  filterTocChapters,
  formatBytes,
  formatEta,
  formatUploadSpeed,
  normalizeTocQuery,
  summarizeImageProgress,
  summarizeTextProgress,
  type UploadMeterSnapshot,
} from "@/lib/ux-helpers";

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

interface HealthInfo {
  ok: boolean;
  service?: string;
  error?: string;
}

interface UploadRecord {
  id: string;
  name: string;
  storedName: string;
  size: number;
  mime: string;
  uploadedAt: string;
  extension: string;
}

interface ChapterRecord {
  id: string;
  index: number;
  title: string;
  sourceTitle?: string;
  file: string;
  charCount: number;
  status?: "pending" | "done";
}

interface BookRecord {
  id: string;
  uploadId: string;
  sourceName: string;
  title: string;
  titleZh: string;
  author?: string;
  authorZh?: string;
  sourceLang?: string;
  targetLang: string;
  status: "translating" | "done" | "error";
  progress: number;
  message?: string;
  totalDocuments: number;
  translatedDocuments: number;
  createdAt: string;
  updatedAt: string;
  sourceType?: "epub" | "pdf" | "mobi";
  translatedImages?: string[];
  skippedImages?: string[];
  imageCount?: number;
  imagesTranslated?: number;
  imagesSkipped?: number;
  pdfLayout?: boolean;
  pdfPageCount?: number;
  translatedPdfFile?: string;
  translatedPdfUpdatedAt?: string;
  pdfBuildError?: string;
  preprocess?: {
    stage: string;
    label: string;
    progress: number;
    startedAt?: string;
    updatedAt?: string;
  };
  chapters: ChapterRecord[];
}

interface ReadingProgress {
  bookId: string;
  kind: "chapter" | "pdf";
  chapterId?: string;
  chapterIndex?: number;
  chapterTitle?: string;
  scrollRatio?: number;
  page?: number;
  pageCount?: number;
  variant?: PdfVariant;
  percent: number;
  updatedAt: string;
}

interface VfsEntry {
  name: string;
  displayName: string;
  path: string;
  type: "directory" | "file";
  size?: number;
  mime?: string;
  bookId?: string;
  chapterId?: string;
}

interface VfsFile {
  path: string;
  name: string;
  displayName: string;
  mime: string;
  content: string;
  bookId: string;
  chapterId?: string;
  chapterTitle?: string;
}

interface ReaderHistoryEntry {
  kind: "dir" | "file" | "pdf";
  path: string;
  variant?: PdfVariant;
}

type ReaderFontKey = "sans" | "serif" | "wenkai" | "system";

const READER_FONTS: Record<ReaderFontKey, { label: string; stack: string }> = {
  sans: {
    label: "思源黑体",
    stack: '"Noto Sans SC Variable", "PingFang SC", "Microsoft YaHei", sans-serif',
  },
  serif: {
    label: "思源宋体",
    stack: '"Noto Serif SC Variable", "Songti SC", "SimSun", serif',
  },
  wenkai: {
    label: "霞鹜文楷",
    stack: '"LXGW WenKai", "KaiTi", "STKaiti", serif',
  },
  system: {
    label: "系统默认",
    stack: 'ui-sans-serif, system-ui, "PingFang SC", "Microsoft YaHei", sans-serif',
  },
};

const READER_FONT_STORAGE_KEY = "libreget-reader-font";
const READER_FONT_SIZE_STORAGE_KEY = "libreget-reader-font-size";
const READER_FONT_SIZE_MIN = 13;
const READER_FONT_SIZE_MAX = 24;
const PROGRESS_MINIMIZED_STORAGE_KEY = "libreget-progress-minimized";

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function uploadWithProgress<T>(
  url: string,
  form: FormData,
  onProgress: (loaded: number, total: number) => void,
  onUploaded?: () => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded, event.total);
    };
    xhr.upload.onload = () => {
      if (onUploaded) onUploaded();
      else onProgress(1, 1);
    };
    xhr.onload = () => {
      let data: (T & { ok?: boolean; error?: string }) | null = null;
      try {
        data = JSON.parse(xhr.responseText) as T & {
          ok?: boolean;
          error?: string;
        };
      } catch {
        data = null;
      }
      if (xhr.status < 200 || xhr.status >= 300 || !data || data.ok === false) {
        reject(new Error(data?.error ?? `请求失败（HTTP ${xhr.status}）`));
        return;
      }
      resolve(data as T);
    };
    xhr.onerror = () => reject(new Error("网络错误，上传失败"));
    xhr.onabort = () => reject(new Error("上传已取消"));
    xhr.send(form);
  });
}

async function waitForBookPreprocess(
  bookId: string,
  onUpdate: (book: BookRecord) => void,
  timeoutMs = 15 * 60 * 1000,
): Promise<BookRecord> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const data = await api<{ book: BookRecord }>(
        `/api/books/${encodeURIComponent(bookId)}`,
      );
      const book = data.book;
      onUpdate(book);
      if (book.preprocess?.stage === "done") return book;
      if (book.status === "error" || book.preprocess?.stage === "error") {
        throw new Error(book.preprocess?.label || book.message || "原文解析失败");
      }
      if (!book.preprocess && book.chapters.length > 0) return book;
    } catch (error) {
      const message = errorMessage(error);
      if (!/Book not found|HTTP 404/.test(message)) throw error;
    }
    await new Promise((resolve) => window.setTimeout(resolve, 400));
  }
  throw new Error("解析超时，请稍后在书库中查看进度");
}

function formatTime(iso?: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}
function formatReadingPercent(percent?: number): string {
  if (!percent || !Number.isFinite(percent) || percent <= 0) return "0";
  if (percent >= 99.95) return "100";
  if (percent < 1) return percent.toFixed(1);
  return String(Math.round(percent));
}
function pathResolveVirtual(baseDir: string, target: string): string {
  const parts = `${baseDir}/${target}`.split("/").filter(Boolean);
  const resolved: string[] = [];
  for (const part of parts) {
    if (part === ".") continue;
    if (part === "..") resolved.pop();
    else resolved.push(part);
  }
  return `/${resolved.join("/")}`;
}
function fileIcon(name: string): ReactNode {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (["mp4", "mkv", "webm", "mov", "avi", "flv"].includes(ext)) {
    return <FileVideo className="size-5" />;
  }
  if (["mp3", "m4a", "opus", "wav", "flac", "ogg", "aac"].includes(ext)) {
    return <FileAudio className="size-5" />;
  }
  if (["jpg", "jpeg", "png", "webp", "gif", "avif"].includes(ext)) {
    return <ImageIcon className="size-5" />;
  }
  if (["vtt", "srt", "txt", "json", "ass", "md", "epub", "pdf", "mobi", "azw3"].includes(ext)) {
    return <FileText className="size-5" />;
  }
  return <Film className="size-5" />;
}
interface MarkdownLinkOptions {
  baseDir?: string;
  progressTargetPath?: string;
  progressLinkRef?: (el: HTMLButtonElement | null) => void;
}
function renderInlineMarkdown(
  text: string,
  onNavigate?: (target: string) => void,
  options?: MarkdownLinkOptions,
  hit?: BookSearchHit,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let visibleOffset = 0;
  const renderText = (part: string) => {
    const start = visibleOffset;
    visibleOffset += part.length;
    return markSearchText(part, hit, start);
  };
  for (const match of readerLinks(text)) {
    if (match.index > lastIndex) {
      nodes.push(renderText(text.slice(lastIndex, match.index)));
    }
    const label = renderText(match[1]);
    const target = match[2];
    const resolvedTarget =
      options?.baseDir && !target.startsWith("/")
        ? pathResolveVirtual(options.baseDir, target)
        : target;
    const isProgressLink =
      Boolean(options?.progressTargetPath) &&
      resolvedTarget === options?.progressTargetPath;
    if (onNavigate && !/^https?:\/\//i.test(target)) {
      nodes.push(
        <button
          key={`${match.index}-${target}`}
          ref={isProgressLink ? options?.progressLinkRef : undefined}
          data-reading-progress-link={isProgressLink ? "true" : undefined}
          type="button"
          onClick={() => onNavigate(target)}
          className={cn(
            "cursor-pointer text-left font-medium underline decoration-primary/30 underline-offset-4 transition-colors hover:decoration-primary",
            isProgressLink &&
              "rounded-md bg-emerald-100/80 px-1.5 py-0.5 text-emerald-900 decoration-emerald-500 ring-1 ring-emerald-300",
          )}
        >
          {label}
          {isProgressLink ? (
            <span className="ml-1.5 rounded-full bg-emerald-600 px-1.5 py-0.5 align-middle text-[10px] font-medium text-white no-underline">
              上次读到
            </span>
          ) : null}
        </button>,
      );
    } else {
      nodes.push(
        <a
          key={`${match.index}-${target}`}
          href={target}
          target="_blank"
          rel="noreferrer"
          className="font-medium text-primary underline decoration-primary/30 underline-offset-4"
        >
          {label}
        </a>,
      );
    }
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) nodes.push(renderText(text.slice(lastIndex)));
  return nodes;
}

function markSearchText(text: string, hit?: BookSearchHit, offset = 0): ReactNode {
  if (!hit) return text;
  const start = Math.max(0, hit.offset - offset);
  const end = Math.min(text.length, hit.offset + hit.match.length - offset);
  if (start >= end) return text;
  return (
    <span key={`search-${offset}`}>
      {text.slice(0, start)}
      <mark data-reader-search-match className="rounded-sm bg-amber-200 text-amber-950">{text.slice(start, end)}</mark>
      {text.slice(end)}
    </span>
  );
}

function ReaderImage({ src, thumbSrc, alt, hit }: { src: string; thumbSrc?: string; alt: string; hit?: BookSearchHit }) {
  const [failed, setFailed] = useState(false);
  const [useFull, setUseFull] = useState(false);
  if (failed) {
    return (
      <div className="my-4 flex w-full flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-border/70 bg-card/40 px-6 py-8 text-center">
        <ImageIcon className="size-6 text-muted-foreground" />
        <p className="text-xs text-muted-foreground">[图片占位] {markSearchText(alt || "插图", hit)}</p>
      </div>
    );
  }
  return (
    <figure className="my-4 flex flex-col items-center gap-2">
      <img
        src={!useFull && thumbSrc ? thumbSrc : src}
        alt={alt || "插图"}
        loading="lazy"
        decoding="async"
        onError={() => {
          if (!useFull && thumbSrc) setUseFull(true);
          else setFailed(true);
        }}
        className="max-h-[70vh] w-auto max-w-full rounded-xl border border-border/70 bg-card/40 object-contain shadow-sm"
      />
      {alt ? <figcaption className="text-xs text-muted-foreground">{markSearchText(alt, hit)}</figcaption> : null}
    </figure>
  );
}

function MarkdownView({
  content,
  bookId,
  onNavigate,
  linkOptions,
  searchHit,
}: {
  content: string;
  bookId?: string;
  onNavigate?: (target: string) => void;
  linkOptions?: MarkdownLinkOptions;
  searchHit?: BookSearchHit;
}) {
  const lines = splitReaderLines(content);
  const blocks: ReactNode[] = [];
  for (const [key, rawLine] of lines.entries()) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    const hit = searchHit?.line === key &&
      readerSearchText(rawLine).slice(searchHit.offset, searchHit.offset + searchHit.match.length) === searchHit.match
      ? searchHit : undefined;
    const imageMatch = READER_IMAGE.exec(line.trim());
    if (imageMatch) {
      const [, alt, target] = imageMatch;
      const fileName = target.split("/").pop() || "";
      const isDirect = /^(https?:|data:|\/)/i.test(target);
      const src = isDirect
        ? target
        : bookId
          ? `/api/books/${bookId}/images/${encodeURIComponent(fileName)}`
          : target;
      const thumbSrc =
        !isDirect && bookId
          ? `/api/books/${bookId}/images/${encodeURIComponent(fileName)}?thumb=1&w=960`
          : undefined;
      blocks.push(<ReaderImage key={`${key}:${src}`} src={src} thumbSrc={thumbSrc} alt={alt} hit={hit} />);
    } else if (line.startsWith("### ")) {
      blocks.push(
        <h3 key={key} className="pt-2 text-base font-semibold tracking-tight text-foreground">
          {renderInlineMarkdown(line.slice(4), onNavigate, linkOptions, hit)}
        </h3>,
      );
    } else if (line.startsWith("## ")) {
      blocks.push(
        <h2 key={key} className="pt-3 text-lg font-semibold tracking-tight text-foreground">
          {renderInlineMarkdown(line.slice(3), onNavigate, linkOptions, hit)}
        </h2>,
      );
    } else if (line.startsWith("# ")) {
      blocks.push(
        <h1 key={key} className="text-2xl font-semibold tracking-tight text-balance text-foreground">
          {renderInlineMarkdown(line.slice(2), onNavigate, linkOptions, hit)}
        </h1>,
      );
    } else if (line.startsWith("> ")) {
      blocks.push(
        <blockquote
          key={key}
          className="rounded-r-xl border-l-2 border-emerald-300 bg-emerald-50/60 px-4 py-2 text-sm text-muted-foreground"
        >
          {renderInlineMarkdown(line.slice(2), onNavigate, linkOptions, hit)}
        </blockquote>,
      );
    } else if (line.startsWith("- ")) {
      blocks.push(
        <p key={key} className="flex gap-2 text-sm leading-7 text-foreground/90">
          <span className="mt-2.5 size-1.5 shrink-0 rounded-full bg-emerald-400" />
          <span>{renderInlineMarkdown(line.slice(2), onNavigate, linkOptions, hit)}</span>
        </p>,
      );
    } else {
      blocks.push(
        <p key={key} className="text-[15px] leading-8 text-foreground/90">
          {renderInlineMarkdown(line, onNavigate, linkOptions, hit)}
        </p>,
      );
    }
  }
  return <div className="space-y-3.5">{blocks}</div>;
}
/* ------------------------------------------------------------------ */
/* Small building blocks                                               */
/* ------------------------------------------------------------------ */
function EmptyState({
  icon,
  title,
  description,
}: {
  icon: ReactNode;
  title: string;
  description: string;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-border/70 bg-card/25 px-6 py-14 text-center">
      <div className="flex size-12 items-center justify-center rounded-2xl border border-border/70 bg-card/60 text-muted-foreground">
        {icon}
      </div>
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">{title}</p>
        <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
          {description}
        </p>
      </div>
    </div>
  );
}

function BookProgressBreakdown({
  book,
  compact = false,
  center = false,
}: {
  book: BookRecord;
  compact?: boolean;
  center?: boolean;
}) {
  const textProgress = summarizeTextProgress(book);
  const imageProgress = summarizeImageProgress(book);
  if (compact) {
    return (
      <div
        className={cn(
          "space-y-0.5 text-[10px] leading-snug text-muted-foreground",
          center && "text-center",
        )}
        data-book-progress="compact"
      >
        <p className="font-mono tabular-nums" data-text-progress>
          {textProgress.label}
        </p>
        {imageProgress.label ? (
          <p
            className="font-mono tabular-nums text-sky-700/90"
            data-image-progress
            title={`插图：已翻译 ${imageProgress.translated} 张，跳过 ${imageProgress.skipped} 张，待处理 ${imageProgress.pending} 张`}
          >
            {imageProgress.label}
          </p>
        ) : null}
      </div>
    );
  }
  return (
    <div
      className="space-y-1.5 rounded-lg border border-border/60 bg-muted/25 px-2.5 py-2"
      data-book-progress="full"
    >
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2 text-[10px]">
          <span className="text-muted-foreground" data-text-progress>
            {textProgress.label}
          </span>
          <span className="font-mono tabular-nums text-emerald-700">
            {textProgress.percent}%
          </span>
        </div>
        <div className="h-1 overflow-hidden rounded-full bg-muted">
          <div
            className="h-full rounded-full bg-emerald-400 transition-[width]"
            style={{
              width: `${Math.max(textProgress.percent > 0 ? 2 : 0, textProgress.percent)}%`,
            }}
          />
        </div>
      </div>
      {imageProgress.label ? (
        <div
          className="space-y-1"
          title={`插图：已翻译 ${imageProgress.translated} 张，跳过 ${imageProgress.skipped} 张，待处理 ${imageProgress.pending} 张`}
        >
          <div className="flex items-center justify-between gap-2 text-[10px]">
            <span className="text-muted-foreground" data-image-progress>
              {imageProgress.label}
              {imageProgress.skipped > 0 ? (
                <span className="ml-1 text-muted-foreground/80">
                  （跳过 {imageProgress.skipped}）
                </span>
              ) : null}
            </span>
            <span className="font-mono tabular-nums text-sky-700">
              {imageProgress.percent ?? 0}%
            </span>
          </div>
          <div className="h-1 overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-sky-400 transition-[width]"
              style={{
                width: `${Math.max((imageProgress.percent ?? 0) > 0 ? 2 : 0, imageProgress.percent ?? 0)}%`,
              }}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

function EpubDownload({ book, compact = false }: { book: BookRecord; compact?: boolean }) {
  if (!book.chapters.length || (book.status !== "done" && !book.chapters.some((chapter) => chapter.status === "done"))) {
    return null;
  }
  return (
    <a
      href={`/api/books/${book.id}/export?format=epub`}
      download
      className={cn(
        "inline-flex items-center gap-1.5 border border-border/80 bg-card/70 font-medium text-foreground transition-colors hover:border-ring/60 hover:bg-muted",
        compact ? "h-7 rounded-md px-2.5 text-[11px]" : "h-9 rounded-full px-3.5 text-xs",
      )}
    >
      <Download className="size-3.5" />
      下载 EPUB
    </a>
  );
}

function BookToc({
  book,
  fill = false,
  activeFilePath,
  activePdfBookId,
  readingProgress,
  onOpenPdf,
  onOpenTocFile,
  onOpenChapter,
  onOpenSearchHit,
}: {
  book: BookRecord;
  fill?: boolean;
  activeFilePath?: string | null;
  activePdfBookId?: string | null;
  readingProgress?: ReadingProgress | null;
  onOpenPdf: (book: BookRecord, variant?: PdfVariant) => void;
  onOpenTocFile: (book: BookRecord) => void;
  onOpenChapter: (book: BookRecord, chapter: ChapterRecord) => void;
  onOpenSearchHit: (book: BookRecord, hit: BookSearchHit) => void;
}) {
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const searchToggleRef = useRef<HTMLButtonElement>(null);
  const tocListRef = useRef<HTMLDivElement>(null);
  const tocScrollTopRef = useRef<number | null>(null);
  useEffect(() => {
    setQuery("");
  }, [book.id]);
  const normalizedQuery = normalizeTocQuery(query);
  const filteredChapters = useMemo(
    () => filterTocChapters(book.chapters, query),
    [book.chapters, query],
  );
  const lastReadId =
    readingProgress?.kind === "chapter" ? readingProgress.chapterId : undefined;
  const clearSearch = () => setQuery("");
  useEffect(() => {
    if (!searchOpen && tocListRef.current && tocScrollTopRef.current !== null) {
      tocListRef.current.scrollTop = tocScrollTopRef.current;
      tocScrollTopRef.current = null;
    }
  }, [searchOpen]);

  return (
    <div
      data-book-toc={book.id}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing && (searchOpen || query)) {
          event.preventDefault();
          event.stopPropagation();
          if (searchOpen) {
            setSearchOpen(false);
            searchToggleRef.current?.focus();
          } else setQuery("");
        }
      }}
      className={cn(
        fill ? "flex h-full min-h-0 flex-col gap-0.5" : "space-y-0.5",
      )}
    >
      {book.sourceType === "pdf" ? (
        <div
          className={cn(
            "mb-1 space-y-0.5 border-b border-border/50 pb-1",
            fill && "shrink-0",
          )}
        >
          <button
            type="button"
            onClick={() => onOpenPdf(book)}
            className={cn(
              "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-[11px] font-medium transition-colors hover:bg-muted",
              activePdfBookId === book.id
                ? "bg-emerald-100/70 text-emerald-900"
                : "text-foreground",
            )}
          >
            <FileText className="size-3 shrink-0 text-emerald-600" />
            {book.translatedPdfFile ? "阅读版式译文 PDF" : "阅读原文 PDF"}
            {book.pdfPageCount ? (
              <span className="ml-auto font-mono text-[10px] text-muted-foreground">
                {book.pdfPageCount} 页
              </span>
            ) : null}
          </button>
          {book.translatedPdfFile ? (
            <button
              type="button"
              onClick={() => onOpenPdf(book, "original")}
              className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-[11px] text-sky-800 transition-colors hover:bg-sky-50"
            >
              <FileText className="size-3 shrink-0 text-sky-600" />
              阅读原文 PDF
            </button>
          ) : null}
          {book.pdfBuildError ? (
            <p className="px-2 py-0.5 text-[10px] leading-snug text-amber-700">
              译文 PDF 生成失败：{book.pdfBuildError}
            </p>
          ) : null}
        </div>
      ) : null}
      <button
        type="button"
        onClick={() => onOpenTocFile(book)}
        className={cn(
          "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-[11px] font-medium transition-colors hover:bg-muted",
          activeFilePath === `/library/${book.id}/toc.md`
            ? "bg-emerald-100/70 text-emerald-900"
            : "text-foreground",
          fill && "shrink-0",
        )}
      >
        <FileText className="size-3 shrink-0 text-emerald-600" />
        目录 · toc.md
      </button>
      {book.chapters.length > 0 ? (
        <button
          ref={searchToggleRef}
          type="button"
          aria-expanded={searchOpen}
          onClick={() => {
            if (!searchOpen) tocScrollTopRef.current = tocListRef.current?.scrollTop ?? null;
            setSearchOpen(!searchOpen);
          }}
          className="touch-target flex w-full shrink-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-[11px] font-medium text-foreground hover:bg-muted"
        >
          {searchOpen ? <ListTree className="size-3 shrink-0" /> : <Search className="size-3 shrink-0" />}
          {searchOpen ? "返回目录" : "搜索正文"}
        </button>
      ) : null}
      {searchOpen ? (
        <BookContentSearch bookId={book.id} fill={fill} onSelect={(hit) => onOpenSearchHit(book, hit)} />
      ) : null}
      {book.chapters.length > 0 ? (
        <div className={cn("space-y-1 px-0.5 pb-1", fill && "shrink-0", searchOpen && "hidden")}>
          <div className="relative flex items-center">
            <Search
              className="pointer-events-none absolute left-3 size-3.5 text-muted-foreground lg:left-2.5 lg:size-3"
              aria-hidden="true"
            />
            <input
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索目录（中文 / English）"
              aria-label={`搜索《${book.titleZh || book.title}》目录`}
              data-toc-search
              className="h-10 w-full rounded-lg border border-border/80 bg-card/80 pr-11 pl-9 text-xs text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-ring focus:ring-2 focus:ring-ring/20 lg:h-8 lg:pr-8 lg:pl-7 lg:text-[11px]"
            />
            {query ? (
              <button
                type="button"
                onClick={clearSearch}
                aria-label="清除目录搜索"
                title="清除搜索（Esc）"
                className="absolute right-0 inline-flex size-10 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground lg:size-7"
              >
                <X className="size-4 lg:size-3.5" />
              </button>
            ) : null}
          </div>
          {normalizedQuery ? (
            <p
              className="px-1 text-[10px] text-muted-foreground"
              data-toc-result-count
              role="status"
              aria-live="polite"
            >
              {filteredChapters.length > 0
                ? `找到 ${filteredChapters.length} / ${book.chapters.length} 章`
                : `没有匹配的章节（0 / ${book.chapters.length}）`}
            </p>
          ) : null}
        </div>
      ) : null}
      <div
        data-toc-list
        ref={tocListRef}
        className={cn(
          "vfs-scroll space-y-0.5 overflow-y-auto pr-1",
          fill ? "min-h-0 flex-1" : "max-h-[min(55vh,520px)]",
          searchOpen && "hidden",
        )}
      >
        {normalizedQuery && filteredChapters.length === 0 ? (
          <div
            className="flex min-h-[140px] flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-border/70 bg-card/40 px-3 py-6 text-center"
            data-toc-empty
          >
            <Search className="size-4 text-muted-foreground" />
            <p className="text-[11px] font-medium text-foreground">
              没有匹配的章节
            </p>
            <p className="text-[10px] leading-relaxed text-muted-foreground">
              试试其他关键词，或按 Esc 清空搜索
            </p>
            <button
              type="button"
              onClick={clearSearch}
              className="touch-target mt-1 inline-flex h-10 cursor-pointer items-center gap-1 rounded-full border border-border/80 bg-card px-3 text-[10px] font-medium text-foreground transition-colors hover:bg-muted lg:h-7"
            >
              清空搜索
            </button>
          </div>
        ) : (
          filteredChapters.map((chapter) => {
            const chapterPath = `/library/${book.id}/chapters/${chapter.id}.md`;
            const active = activeFilePath === chapterPath;
            const lastRead = lastReadId === chapter.id;
            return (
              <button
                key={chapter.id}
                type="button"
                data-last-read={lastRead ? "true" : undefined}
                data-toc-chapter={chapter.id}
                onClick={() => onOpenChapter(book, chapter)}
                className={cn(
                  "touch-target flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-[11px] transition-colors hover:bg-muted",
                  active
                    ? "bg-emerald-100/70 font-medium text-emerald-900"
                    : lastRead
                      ? "bg-emerald-50/70 text-emerald-900"
                      : "text-foreground/85",
                )}
              >
                <span className="w-6 shrink-0 text-right font-mono text-[10px] text-muted-foreground">
                  {chapter.index}
                </span>
                <span className="min-w-0 flex-1 truncate">{chapter.title}</span>
                {lastRead && !active ? (
                  <span className="shrink-0 rounded-full bg-emerald-100 px-1.5 py-0.5 text-[9px] font-medium text-emerald-700">
                    上次读到
                  </span>
                ) : null}
                {chapter.status && chapter.status !== "done" ? (
                  <span
                    className="size-1.5 shrink-0 rounded-full bg-amber-400"
                    title="待翻译"
                  />
                ) : null}
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Glossary dialog                                                     */
/* ------------------------------------------------------------------ */

interface GlossaryPayload {
  bookId: string;
  path: string;
  exists: boolean;
  version: 1;
  entries: GlossaryEntry[];
  count: number;
  updatedAt?: string;
}

interface GlossaryDraftEntry {
  id: string;
  source: string;
  target: string;
  note: string;
  category: string;
}

let glossaryDraftSeq = 0;
function nextGlossaryDraftId(): string {
  glossaryDraftSeq += 1;
  return `glossary-draft-${glossaryDraftSeq}`;
}

function toGlossaryDrafts(entries: GlossaryEntry[]): GlossaryDraftEntry[] {
  return entries.map((entry) => ({
    id: nextGlossaryDraftId(),
    source: entry.source ?? "",
    target: entry.target ?? "",
    note: entry.note ?? "",
    category: entry.category ?? "",
  }));
}

function glossaryDraftKey(source: string): string {
  return source.trim().toLowerCase();
}

function glossarySignature(
  entries: Array<{ source: string; target: string; note?: string; category?: string }>,
): string {
  return JSON.stringify(
    entries.map((entry) => [
      (entry.source ?? "").trim(),
      (entry.target ?? "").trim(),
      (entry.note ?? "").trim(),
      (entry.category ?? "").trim(),
    ]).sort(([a], [b]) => a.localeCompare(b)),
  );
}

function GlossaryDialog({
  bookId,
  bookTitle,
  onClose,
  onCountChange,
}: {
  bookId: string;
  bookTitle: string;
  onClose: () => void;
  onCountChange: (bookId: string, count: number) => void;
}) {
  const [entries, setEntries] = useState<GlossaryDraftEntry[]>([]);
  const [savedEntries, setSavedEntries] = useState<GlossaryEntry[]>([]);
  const [conflicts, setConflicts] = useState<GlossaryConflict[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const listEndRef = useRef<HTMLDivElement | null>(null);

  const dirty = loaded && glossarySignature(entries) !== glossarySignature(savedEntries);
  const close = useCallback(() => {
    if (!saving && (!dirty || window.confirm("放弃未保存的术语表修改？"))) onClose();
  }, [dirty, onClose, saving]);

  const fetchGlossary = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const data = await api<{ ok: true; glossary: GlossaryPayload }>(
          `/api/books/${encodeURIComponent(bookId)}/glossary`,
          { signal, cache: "no-store" },
        );
        const nextEntries = data.glossary.entries ?? [];
        setEntries(toGlossaryDrafts(nextEntries));
        setSavedEntries(nextEntries);
        setConflicts([]);
        setLoaded(true);
        onCountChange(bookId, data.glossary.count ?? nextEntries.length);
      } catch (err) {
        if (signal?.aborted) return;
        setError(errorMessage(err));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [bookId, onCountChange],
  );

  useEffect(() => {
    const controller = new AbortController();
    void fetchGlossary(controller.signal);
    return () => controller.abort();
  }, [fetchGlossary]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      close();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [close]);

  const addEntry = () => {
    if (saving || loading) return;
    setEntries((prev) => [
      ...prev,
      { id: nextGlossaryDraftId(), source: "", target: "", note: "", category: "" },
    ]);
    setNotice(null);
    window.setTimeout(() => {
      listEndRef.current?.scrollIntoView({ block: "nearest" });
    }, 0);
  };

  const updateEntry = (
    id: string,
    field: "source" | "target" | "note" | "category",
    value: string,
  ) => {
    setEntries((prev) =>
      prev.map((entry) => (entry.id === id ? { ...entry, [field]: value } : entry)),
    );
    setNotice(null);
  };

  const removeEntry = (id: string) => {
    if (saving) return;
    setEntries((prev) => prev.filter((entry) => entry.id !== id));
    setNotice(null);
  };

  const reload = () => {
    if (saving || loading) return;
    if (dirty && !window.confirm("放弃未保存的修改并重新加载术语表？")) return;
    setNotice(null);
    void fetchGlossary();
  };

  const save = async () => {
    if (saving || loading || !loaded || conflicts.length) return;
    setError(null);
    setNotice(null);
    const cleaned: GlossaryEntry[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < entries.length; i += 1) {
      const row = entries[i];
      const source = row.source.trim();
      const target = row.target.trim();
      const note = row.note.trim();
      const category = row.category.trim();
      if (!source && !target && !note && !category) continue;
      if (!source) {
        setError(`第 ${i + 1} 条术语缺少原文术语`);
        return;
      }
      if (!target) {
        setError(`第 ${i + 1} 条术语「${source}」缺少中文译名`);
        return;
      }
      const key = glossaryDraftKey(source);
      if (seen.has(key)) {
        setError(`原文术语「${source}」重复出现，请合并为一条`);
        return;
      }
      seen.add(key);
      cleaned.push({
        source,
        target,
        ...(note ? { note } : {}),
        ...(category ? { category } : {}),
      });
    }
    const originals = new Map(savedEntries.map((entry) => [glossaryDraftKey(entry.source), entry]));
    const changed = cleaned.filter((entry) => {
      const original = originals.get(glossaryDraftKey(entry.source));
      return !original || glossarySignature([entry]) !== glossarySignature([original]);
    });
    const remove = savedEntries.filter((entry) => !seen.has(glossaryDraftKey(entry.source))).map((entry) => entry.source);
    if (!changed.length && !remove.length) {
      setEntries(toGlossaryDrafts(savedEntries));
      return;
    }
    const baseline = Object.fromEntries([...changed.map((entry) => entry.source), ...remove].map((source) => [
      source, originals.get(glossaryDraftKey(source)) ?? null,
    ]));
    setSaving(true);
    try {
      const data = await api<{ ok: true; glossary: GlossaryPayload }>(
        `/api/books/${encodeURIComponent(bookId)}/glossary`,
        {
          method: "PUT",
          body: JSON.stringify({ entries: changed, remove, baseline }),
        },
      );
      const nextEntries = data.glossary.entries ?? [];
      setEntries(toGlossaryDrafts(nextEntries));
      setSavedEntries(nextEntries);
      onCountChange(bookId, data.glossary.count ?? nextEntries.length);
      setNotice(`已保存，共 ${data.glossary.count ?? nextEntries.length} 条术语`);
      showPolishedToast({
        title: "术语表已保存",
        description: `${bookTitle} · ${data.glossary.count ?? nextEntries.length} 条`,
        rimVariant: "success",
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const detail = err.data as { conflicts: GlossaryConflict[] };
        setConflicts(detail.conflicts);
      } else {
        setError(errorMessage(err));
      }
    } finally {
      setSaving(false);
    }
  };

  const resolveConflict = ({ source, current }: GlossaryConflict, useCurrent: boolean) => {
    const key = glossaryDraftKey(source);
    const keepOtherEntries = (entry: GlossaryEntry) => glossaryDraftKey(entry.source) !== key;
    setSavedEntries((previous) => [...previous.filter(keepOtherEntries), ...(current ? [current] : [])]);
    if (useCurrent) {
      setEntries((previous) => [...previous.filter(keepOtherEntries), ...toGlossaryDrafts(current ? [current] : [])]);
    }
    setConflicts((previous) => previous.filter((item) => glossaryDraftKey(item.source) !== key));
  };

  return (
    <div
      className="fixed inset-0 z-[150] flex items-center justify-center bg-foreground/20 p-3 backdrop-blur-sm sm:p-4"
      onClick={close}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="术语表"
        className="flex max-h-[calc(100dvh-1.5rem)] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-2xl sm:max-h-[calc(100dvh-2rem)]"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border/60 px-4 py-3">
          <div className="flex min-w-0 items-start gap-2.5">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-emerald-200 bg-emerald-50 text-emerald-600">
              <BookMarked className="size-4" />
            </div>
            <div className="min-w-0">
              <p className="flex flex-wrap items-center gap-2 text-sm font-semibold">
                术语表
                <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-mono text-[10px] font-medium text-emerald-700">
                  {entries.length} 条
                </span>
              </p>
              <p className="mt-0.5 line-clamp-1 text-[11px] text-muted-foreground">
                {bookTitle} · 翻译与校验共用的术语 / 人名译名
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={close}
            aria-disabled={saving || undefined}
            aria-label="关闭术语表"
            title="关闭（Esc）"
            className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border/80 bg-card/70 text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:bg-muted/40 aria-disabled:text-muted-foreground"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/50 bg-muted/20 px-4 py-2">
          <p className="text-[11px] text-muted-foreground">
            {loading
              ? "正在读取术语表…"
              : dirty
                ? "有未保存的修改"
                : "修改后点击「保存术语表」写入 glossary.json"}
          </p>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={reload}
              aria-disabled={saving || loading || undefined}
              aria-label="重新加载术语表"
              title="重新加载术语表"
              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-card px-2.5 text-[11px] font-medium text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:bg-muted/40 aria-disabled:text-muted-foreground"
            >
              <RefreshCw className={cn("size-3", loading && "animate-spin")} />
              重新加载
            </button>
            <button
              type="button"
              onClick={addEntry}
              aria-disabled={saving || loading || undefined}
              className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-3 text-[11px] font-medium text-emerald-700 transition-colors hover:border-emerald-300 hover:bg-emerald-100/80 aria-disabled:cursor-not-allowed aria-disabled:border-border aria-disabled:bg-muted/40 aria-disabled:text-muted-foreground"
            >
              <Plus className="size-3" />
              添加词条
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto bg-muted/10 px-4 py-3">
          {loading && !loaded ? (
            <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border/70 bg-card/60 px-4 py-10 text-center text-xs text-muted-foreground">
              <Loader2 className="size-5 animate-spin text-emerald-600" />
              正在加载术语表…
            </div>
          ) : (
            <div className="space-y-2">
              {conflicts.length ? (
                <section className="space-y-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950">
                  <p role="alert">这些术语已被其他编辑者修改。草稿已保留；请逐条处理冲突后再保存。</p>
                  {conflicts.map((conflict) => (
                    <div key={conflict.source} className="flex flex-wrap items-center gap-2 border-t border-amber-200 pt-2">
                      <p className="min-w-0 flex-1 break-words">
                        <strong>{conflict.source}</strong> · 当前：{conflict.current
                          ? [conflict.current.target, conflict.current.category, conflict.current.note].filter(Boolean).join(" · ")
                          : "已删除"}
                      </p>
                      <Button type="button" size="xs" variant="outline" disabled={loading} onClick={() => resolveConflict(conflict, true)}>采用当前版本</Button>
                      <Button type="button" size="xs" variant="outline" disabled={loading} onClick={() => resolveConflict(conflict, false)}>保留我的修改</Button>
                    </div>
                  ))}
                </section>
              ) : null}
              {error ? (
                <div className="flex items-start gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 break-words">{error}</span>
                </div>
              ) : null}
              {notice ? (
                <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs text-emerald-800">
                  <Check className="size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 break-words">{notice}</span>
                </div>
              ) : null}
              {!loaded && error ? (
                <div className="flex justify-center pt-1">
                  <button
                    type="button"
                    onClick={() => void fetchGlossary()}
                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-card px-3 text-[11px] font-medium text-foreground transition-colors hover:border-ring/60 hover:bg-muted"
                  >
                    <RefreshCw className="size-3" />
                    重试
                  </button>
                </div>
              ) : null}
              {loaded && entries.length === 0 ? (
                <EmptyState
                  icon={<BookMarked className="size-5" />}
                  title="还没有术语"
                  description="添加重要人名、地名或专业术语及其中文译名，翻译和译文校验会按这里的译名保持一致。"
                />
              ) : null}
              {entries.map((entry, index) => (
                <div
                  key={entry.id}
                  className="rounded-xl border border-border/70 bg-card p-3 shadow-sm"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="rounded-full bg-muted px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
                      #{index + 1}
                    </span>
                    <button
                      type="button"
                      onClick={() => removeEntry(entry.id)}
                      aria-disabled={saving || undefined}
                      aria-label={`删除术语 ${entry.source.trim() || `#${index + 1}`}`}
                      title="删除词条"
                      className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border border-border/80 bg-card px-2.5 text-[11px] font-medium text-muted-foreground transition-colors hover:border-destructive/50 hover:text-destructive aria-disabled:cursor-not-allowed aria-disabled:bg-muted/40 aria-disabled:text-muted-foreground"
                    >
                      <Trash2 className="size-3" />
                      删除
                    </button>
                  </div>
                  <div className="mt-2 grid gap-2 sm:grid-cols-2">
                    <label className="min-w-0 space-y-1">
                      <span className="block text-[11px] font-medium text-muted-foreground">
                        原文术语
                      </span>
                      <input
                        type="text"
                        value={entry.source}
                        onChange={(event) =>
                          updateEntry(entry.id, "source", event.target.value)
                        }
                        readOnly={saving}
                        aria-disabled={saving || undefined}
                        placeholder="例如 Epistemic"
                        className="h-9 w-full rounded-lg border border-border bg-card px-2.5 text-xs text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-ring focus:ring-2 focus:ring-ring/20 aria-disabled:bg-muted/40"
                      />
                    </label>
                    <label className="min-w-0 space-y-1">
                      <span className="block text-[11px] font-medium text-muted-foreground">
                        中文译名
                      </span>
                      <input
                        type="text"
                        value={entry.target}
                        onChange={(event) =>
                          updateEntry(entry.id, "target", event.target.value)
                        }
                        readOnly={saving}
                        aria-disabled={saving || undefined}
                        placeholder="例如 认识论的"
                        className="h-9 w-full rounded-lg border border-border bg-card px-2.5 text-xs text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-ring focus:ring-2 focus:ring-ring/20 aria-disabled:bg-muted/40"
                      />
                    </label>
                  </div>
                  <div className="mt-2 grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,180px)]">
                    <label className="min-w-0 space-y-1">
                      <span className="block text-[11px] font-medium text-muted-foreground">
                        备注（可选）
                      </span>
                      <input
                        type="text"
                        value={entry.note}
                        onChange={(event) =>
                          updateEntry(entry.id, "note", event.target.value)
                        }
                        readOnly={saving}
                        aria-disabled={saving || undefined}
                        placeholder="译名说明、首次出现章节等"
                        className="h-9 w-full rounded-lg border border-border bg-card px-2.5 text-xs text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-ring focus:ring-2 focus:ring-ring/20 aria-disabled:bg-muted/40"
                      />
                    </label>
                    <label className="min-w-0 space-y-1">
                      <span className="block text-[11px] font-medium text-muted-foreground">
                        分类（可选）
                      </span>
                      <input
                        type="text"
                        value={entry.category}
                        onChange={(event) =>
                          updateEntry(entry.id, "category", event.target.value)
                        }
                        readOnly={saving}
                        aria-disabled={saving || undefined}
                        placeholder="人物 / 术语 / 地名"
                        className="h-9 w-full rounded-lg border border-border bg-card px-2.5 text-xs text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-ring focus:ring-2 focus:ring-ring/20 aria-disabled:bg-muted/40"
                      />
                    </label>
                  </div>
                </div>
              ))}
              <div ref={listEndRef} />
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border/60 bg-card px-4 py-3">
          <p className="text-[11px] text-muted-foreground">
            {loaded
              ? `${entries.filter((entry) => entry.source.trim() || entry.target.trim()).length} 条有效术语`
              : "尚未加载"}
            {dirty ? " · 未保存" : ""}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={close}
              aria-disabled={saving || undefined}
              className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-card px-3.5 text-xs font-medium text-foreground transition-colors hover:border-ring/60 hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:bg-muted/40 aria-disabled:text-muted-foreground"
            >
              关闭
            </button>
            <button
              type="button"
              onClick={() => void save()}
              aria-disabled={saving || loading || !loaded || !dirty || conflicts.length > 0 || undefined}
              className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full border border-emerald-600 bg-emerald-600 px-4 text-xs font-medium text-white transition-colors hover:border-emerald-700 hover:bg-emerald-700 aria-disabled:cursor-not-allowed aria-disabled:border-border aria-disabled:bg-muted/50 aria-disabled:text-muted-foreground"
            >
              {saving ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Save className="size-3.5" />
              )}
              {saving ? "保存中…" : "保存术语表"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Main app                                                            */
/* ------------------------------------------------------------------ */

export default function ShuyiApp() {
  const [health, setHealth] = useState<HealthInfo | null>(null);

  // Uploads & MCP
  const [uploads, setUploads] = useState<UploadRecord[]>([]);
  const [uploadsLoading, setUploadsLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [uploadStage, setUploadStage] = useState<"idle" | "uploading" | "processing">("idle");
  const [uploadProcessLabel, setUploadProcessLabel] = useState<string | null>(null);
  const [uploadProcessProgress, setUploadProcessProgress] = useState<number | null>(null);
  const [uploadingName, setUploadingName] = useState<string | null>(null);
  const [uploadingSize, setUploadingSize] = useState(0);
  const [uploadMetrics, setUploadMetrics] = useState<UploadMeterSnapshot | null>(
    null,
  );
  const uploadMeterRef = useRef<ReturnType<typeof createUploadMeter> | null>(
    null,
  );
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [uploadDialogOpen, setUploadDialogOpen] = useState(false);
  const [mcpDialogOpen, setMcpDialogOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [mobileTocOpen, setMobileTocOpen] = useState(false);
  const [glossaryBookId, setGlossaryBookId] = useState<string | null>(null);
  const [glossaryCounts, setGlossaryCounts] = useState<Record<string, number>>({});
  const [chapterEdit, setChapterEdit] = useState<{ bookId: string; chapterId: string; path: string } | null>(null);
  const [origin, setOrigin] = useState("");
  const [copiedMcp, setCopiedMcp] = useState(false);
  const uploadInputRef = useRef<HTMLInputElement>(null);

  // Translated books & virtual library
  const [books, setBooks] = useState<BookRecord[]>([]);
  const [booksLoading, setBooksLoading] = useState(false);
  const [translatingIds, setTranslatingIds] = useState<Record<string, boolean>>({});
  const [vfsPath, setVfsPath] = useState("/library");
  const [vfsEntries, setVfsEntries] = useState<VfsEntry[]>([]);
  const [vfsLoading, setVfsLoading] = useState(false);
  const [vfsError, setVfsError] = useState<string | null>(null);
  const [activeFile, setActiveFile] = useState<VfsFile | null>(null);
  const [activePdf, setActivePdf] = useState<{
    bookId: string;
    variant: PdfVariant;
  } | null>(null);
  const pdfReaderRef = useRef<PdfReaderHandle>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const fileRequestRef = useRef<AbortController | null>(null);
  const [chapterSearchHit, setChapterSearchHit] = useState<BookSearchHit>();
  const [copiedVfsPath, setCopiedVfsPath] = useState(false);
  const vfsPathRef = useRef("/library");
  const historyRef = useRef<ReaderHistoryEntry[]>([]);
  const historyIndexRef = useRef(-1);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [historyCount, setHistoryCount] = useState(0);
  const [readerOpen, setReaderOpen] = useState(false);
  const [readerFullscreen, setReaderFullscreen] = useState(false);
  const [libraryCategory, setLibraryCategory] = useState<"uploads" | "translated">(
    "translated",
  );
  const [expandedBookId, setExpandedBookId] = useState<string | null>(null);
  const [selectedBookId, setSelectedBookId] = useState<string | null>(null);
  const [selectedUploadId, setSelectedUploadId] = useState<string | null>(null);
  const [readerFont, setReaderFont] = useState<ReaderFontKey>("sans");
  const [readerFontSize, setReaderFontSize] = useState(16);
  const [readerPrefsLoaded, setReaderPrefsLoaded] = useState(false);
  const [progressMinimized, setProgressMinimized] = useState(false);
  const [progressPrefsLoaded, setProgressPrefsLoaded] = useState(false);
  const readerCardRef = useRef<HTMLDivElement>(null);
  const readerScrollRef = useRef<HTMLDivElement>(null);
  const progressLinkRef = useRef<HTMLButtonElement | null>(null);
  const lastSidebarTocBookRef = useRef<string | null>(null);
  const [tocJumpTick, setTocJumpTick] = useState(0);
  const [sidebarTocScrollTick, setSidebarTocScrollTick] = useState(0);
  const [readingProgress, setReadingProgress] = useState<
    Record<string, ReadingProgress>
  >({});
  const readingProgressRef = useRef<Record<string, ReadingProgress>>({});
  const pendingProgressRef = useRef<Map<string, ReadingProgress>>(new Map());
  const progressFlushTimerRef = useRef<number | null>(null);
  const scrollSaveTimerRef = useRef<number | null>(null);
  const activeFileRef = useRef<VfsFile | null>(null);
  const activeBookRef = useRef<BookRecord | null>(null);
  const activePdfRef = useRef<{ bookId: string; variant: PdfVariant } | null>(
    null,
  );

  useEffect(() => {
    try {
      const storedFont = window.localStorage.getItem(READER_FONT_STORAGE_KEY);
      if (storedFont && storedFont in READER_FONTS) {
        setReaderFont(storedFont as ReaderFontKey);
      }
      const storedSize = Number(
        window.localStorage.getItem(READER_FONT_SIZE_STORAGE_KEY),
      );
      if (
        Number.isFinite(storedSize) &&
        storedSize >= READER_FONT_SIZE_MIN &&
        storedSize <= READER_FONT_SIZE_MAX
      ) {
        setReaderFontSize(Math.round(storedSize));
      }
    } catch {
      // localStorage may be unavailable (private mode / SSR); keep defaults.
    }
    setReaderPrefsLoaded(true);
  }, []);

  useEffect(() => {
    if (!readerPrefsLoaded) return;
    try {
      window.localStorage.setItem(READER_FONT_STORAGE_KEY, readerFont);
      window.localStorage.setItem(
        READER_FONT_SIZE_STORAGE_KEY,
        String(readerFontSize),
      );
    } catch {
      // Ignore persistence failures.
    }
  }, [readerFont, readerFontSize, readerPrefsLoaded]);

  useEffect(() => {
    try {
      setProgressMinimized(
        window.localStorage.getItem(PROGRESS_MINIMIZED_STORAGE_KEY) === "1",
      );
    } catch {
      // Ignore storage failures.
    }
    setProgressPrefsLoaded(true);
  }, []);

  useEffect(() => {
    if (!progressPrefsLoaded) return;
    try {
      window.localStorage.setItem(
        PROGRESS_MINIMIZED_STORAGE_KEY,
        progressMinimized ? "1" : "0",
      );
    } catch {
      // Ignore persistence failures.
    }
  }, [progressMinimized, progressPrefsLoaded]);

  const flushReadingProgress = useCallback(async () => {
    if (progressFlushTimerRef.current !== null) {
      window.clearTimeout(progressFlushTimerRef.current);
      progressFlushTimerRef.current = null;
    }
    const pending = Array.from(pendingProgressRef.current.values());
    pendingProgressRef.current.clear();
    await Promise.all(
      pending.map(async (progress) => {
        try {
          const data = await api<{ progress: ReadingProgress }>(
            `/api/books/${progress.bookId}/reading-progress`,
            {
              method: "PUT",
              body: JSON.stringify(progress),
              keepalive: true,
            },
          );
          if (!pendingProgressRef.current.has(progress.bookId)) {
            const next = {
              ...readingProgressRef.current,
              [progress.bookId]: data.progress,
            };
            readingProgressRef.current = next;
            setReadingProgress(next);
          }
        } catch {
          // Reading progress is best-effort; ignore transient failures.
        }
      }),
    );
  }, []);

  const queueReadingProgress = useCallback(
    (progress: ReadingProgress, immediate = false) => {
      const next = {
        ...readingProgressRef.current,
        [progress.bookId]: progress,
      };
      readingProgressRef.current = next;
      setReadingProgress(next);
      pendingProgressRef.current.set(progress.bookId, progress);
      if (immediate) {
        void flushReadingProgress();
        return;
      }
      if (progressFlushTimerRef.current !== null) return;
      progressFlushTimerRef.current = window.setTimeout(() => {
        progressFlushTimerRef.current = null;
        void flushReadingProgress();
      }, 700);
    },
    [flushReadingProgress],
  );

  const refreshReadingProgress = useCallback(async () => {
    try {
      const data = await api<{
        progress: Record<string, ReadingProgress>;
      }>("/api/reading-progress");
      const next: Record<string, ReadingProgress> = { ...data.progress };
      for (const [bookId, pending] of pendingProgressRef.current) {
        next[bookId] = pending;
      }
      readingProgressRef.current = next;
      setReadingProgress(next);
    } catch {
      // Ignore progress loading failures; reading still works without it.
    }
  }, []);

  const captureChapterProgress = useCallback(
    (immediate = false) => {
      const el = readerScrollRef.current;
      const file = activeFileRef.current;
      const book = activeBookRef.current;
      if (!el || !file?.chapterId || !book) return;
      const chapterIndex = book.chapters.findIndex(
        (chapter) => chapter.id === file.chapterId,
      );
      if (chapterIndex < 0) return;
      const max = el.scrollHeight - el.clientHeight;
      const ratio = max > 0 ? Math.min(1, Math.max(0, el.scrollTop / max)) : 1;
      const total = book.chapters.length || 1;
      const percent = Math.min(100, ((chapterIndex + ratio) / total) * 100);
      const chapter = book.chapters[chapterIndex];
      queueReadingProgress(
        {
          bookId: book.id,
          kind: "chapter",
          chapterId: file.chapterId,
          chapterIndex,
          chapterTitle: file.chapterTitle ?? chapter.title,
          scrollRatio: Math.round(ratio * 10000) / 10000,
          percent: Math.round(percent * 100) / 100,
          updatedAt: new Date().toISOString(),
        },
        immediate,
      );
    },
    [queueReadingProgress],
  );

  const handleReaderScroll = useCallback(() => {
    if (scrollSaveTimerRef.current !== null) return;
    scrollSaveTimerRef.current = window.setTimeout(() => {
      scrollSaveTimerRef.current = null;
      captureChapterProgress();
    }, 250);
  }, [captureChapterProgress]);

  const handlePdfProgress = useCallback(
    (info: { page: number; pageCount: number; variant: PdfVariant }) => {
      const bookId = activePdfRef.current?.bookId;
      if (!bookId) return;
      const percent =
        info.pageCount > 0
          ? Math.min(100, (info.page / info.pageCount) * 100)
          : 0;
      queueReadingProgress({
        bookId,
        kind: "pdf",
        page: info.page,
        pageCount: info.pageCount,
        variant: info.variant,
        percent: Math.round(percent * 100) / 100,
        updatedAt: new Date().toISOString(),
      });
    },
    [queueReadingProgress],
  );

  useEffect(() => {
    const onPageHide = () => {
      if (scrollSaveTimerRef.current !== null) {
        window.clearTimeout(scrollSaveTimerRef.current);
        scrollSaveTimerRef.current = null;
      }
      captureChapterProgress(true);
      void flushReadingProgress();
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      if (scrollSaveTimerRef.current !== null) {
        window.clearTimeout(scrollSaveTimerRef.current);
        scrollSaveTimerRef.current = null;
      }
      if (progressFlushTimerRef.current !== null) {
        window.clearTimeout(progressFlushTimerRef.current);
        progressFlushTimerRef.current = null;
      }
    };
  }, [captureChapterProgress, flushReadingProgress]);

  const refreshHealth = useCallback(async () => {
    try {
      const data = await api<HealthInfo>("/api/health");
      setHealth(data);
    } catch (error) {
      setHealth({ ok: false, error: errorMessage(error) });
    }
  }, []);
  const refreshUploads = useCallback(async (silent = false) => {
    if (!silent) setUploadsLoading(true);
    try {
      const data = await api<{ files: UploadRecord[] }>("/api/uploads");
      setUploads(data.files);
    } catch (error) {
      if (!silent) {
        showPolishedToast({
          title: "读取上传列表失败",
          description: errorMessage(error),
          rimVariant: "destructive",
        });
      }
    } finally {
      if (!silent) setUploadsLoading(false);
    }
  }, []);

  const refreshBooks = useCallback(async (silent = false) => {
    if (!silent) setBooksLoading(true);
    try {
      const data = await api<{ books: BookRecord[] }>("/api/books");
      setBooks(data.books);
    } catch (error) {
      if (!silent) {
        showPolishedToast({
          title: "读取译书列表失败",
          description: errorMessage(error),
          rimVariant: "destructive",
        });
      }
    } finally {
      if (!silent) setBooksLoading(false);
    }
  }, []);

  const loadVfs = useCallback(async (path: string) => {
    setVfsLoading(true);
    setVfsError(null);
    try {
      const data = await api<{ path: string; entries: VfsEntry[] }>(
        `/api/vfs?path=${encodeURIComponent(path)}`,
      );
      setVfsEntries(data.entries);
      vfsPathRef.current = data.path;
      setVfsPath(data.path);
    } catch (error) {
      setVfsError(errorMessage(error));
      setVfsEntries([]);
    } finally {
      setVfsLoading(false);
    }
  }, []);

  const openVfsFile = useCallback(async (path: string, hit?: BookSearchHit) => {
    const request = new AbortController();
    fileRequestRef.current = request;
    setFileLoading(true);
    setVfsError(null);
    try {
      const data = await api<{ file: VfsFile }>(
        `/api/vfs/file?path=${encodeURIComponent(path)}`,
        { signal: request.signal },
      );
      if (!request.signal.aborted) {
        setActiveFile(data.file);
        setChapterSearchHit(hit);
      }
    } catch (error) {
      if (!request.signal.aborted) setVfsError(errorMessage(error));
    } finally {
      if (fileRequestRef.current === request) {
        fileRequestRef.current = null;
        setFileLoading(false);
      }
    }
  }, []);

  const pushHistory = useCallback((entry: ReaderHistoryEntry) => {
    const current = historyRef.current[historyIndexRef.current];
    if (
      current &&
      current.kind === entry.kind &&
      current.path === entry.path &&
      current.variant === entry.variant
    ) {
      return;
    }
    const next = historyRef.current.slice(0, historyIndexRef.current + 1);
    next.push(entry);
    if (next.length > 120) next.splice(0, next.length - 120);
    historyRef.current = next;
    historyIndexRef.current = next.length - 1;
    setHistoryIndex(historyIndexRef.current);
    setHistoryCount(next.length);
  }, []);

  const applyReaderTarget = useCallback(
    async (entry: ReaderHistoryEntry, hit?: BookSearchHit) => {
      captureChapterProgress(true);
      fileRequestRef.current?.abort();
      fileRequestRef.current = null;
      setChapterSearchHit(undefined);
      if (entry.kind !== "file") setFileLoading(false);
      if (entry.kind === "dir") {
        setActiveFile(null);
        setActivePdf(null);
        await loadVfs(entry.path);
        return;
      }
      if (entry.kind === "pdf") {
        setReaderOpen(true);
        setActiveFile(null);
        const bookId = entry.path.split("/")[2] ?? "";
        setActivePdf({ bookId, variant: entry.variant ?? "original" });
        const bookDir = `/library/${bookId}`;
        if (vfsPathRef.current !== bookDir) await loadVfs(bookDir);
        return;
      }
      setReaderOpen(true);
      setActivePdf(null);
      const parent = entry.path.split("/").slice(0, -1).join("/") || "/library";
      await Promise.all([
        vfsPathRef.current === parent ? Promise.resolve() : loadVfs(parent),
        openVfsFile(entry.path, hit),
      ]);
    },
    [captureChapterProgress, loadVfs, openVfsFile],
  );

  const visitReaderTarget = useCallback(
    async (entry: ReaderHistoryEntry, hit?: BookSearchHit) => {
      pushHistory(entry);
      await applyReaderTarget(entry, hit);
    },
    [pushHistory, applyReaderTarget],
  );

  const goHistory = useCallback(
    async (delta: number) => {
      const nextIndex = historyIndexRef.current + delta;
      const entry = historyRef.current[nextIndex];
      if (!entry) return;
      historyIndexRef.current = nextIndex;
      setHistoryIndex(nextIndex);
      await applyReaderTarget(entry);
    },
    [applyReaderTarget],
  );

  const openVfs = useCallback(
    async (path: string) => {
      await visitReaderTarget({ kind: "dir", path });
    },
    [visitReaderTarget],
  );

  const resetReaderHistory = useCallback(
    (entries: ReaderHistoryEntry[]) => {
      historyRef.current = [];
      historyIndexRef.current = -1;
      setHistoryIndex(-1);
      setHistoryCount(0);
      for (const entry of entries) pushHistory(entry);
    },
    [pushHistory],
  );

  const loadBookToc = useCallback(
    async (bookId: string) => {
      setReaderOpen(true);
      setMobileNavOpen(false);
      setMobileTocOpen(false);
      setTocJumpTick((tick) => tick + 1);
      const dir = `/library/${bookId}`;
      const toc = `${dir}/toc.md`;
      resetReaderHistory([
        { kind: "dir", path: dir },
        { kind: "file", path: toc },
      ]);
      await applyReaderTarget({ kind: "file", path: toc });
    },
    [applyReaderTarget, resetReaderHistory],
  );

  const startTranslation = useCallback(
    async (id: string, silent = false) => {
      setTranslatingIds((prev) => ({ ...prev, [id]: true }));
      try {
        await api<{ id: string; status: string }>("/api/books/translate", {
          method: "POST",
          body: JSON.stringify({ id }),
        });
        if (!silent) {
          showPolishedToast({
            title: "已开始翻译为中文",
            description: "后台翻译完成后可在「译书」标签页按虚拟目录浏览",
            rimVariant: "success",
          });
        }
        window.setTimeout(() => void refreshBooks(true), 500);
        window.setTimeout(() => void refreshBooks(true), 2500);
      } catch (error) {
        showPolishedToast({
          title: "启动翻译失败",
          description: errorMessage(error),
          rimVariant: "destructive",
        });
      } finally {
        setTranslatingIds((prev) => ({ ...prev, [id]: false }));
      }
    },
    [refreshBooks],
  );
  useEffect(() => {
    setOrigin(window.location.origin);
    void refreshHealth();
    void refreshUploads(true);
    void refreshBooks(true);
    void refreshReadingProgress();
  }, [refreshHealth, refreshUploads, refreshBooks, refreshReadingProgress]);

  const hasTranslatingBooks = useMemo(
    () => books.some((book) => book.status === "translating"),
    [books],
  );

  useEffect(() => {
    if (!hasTranslatingBooks) return;
    const id = window.setInterval(() => {
      void refreshBooks(true);
      if (vfsPath === "/library") void loadVfs("/library");
    }, 2500);
    return () => window.clearInterval(id);
  }, [hasTranslatingBooks, refreshBooks, loadVfs, vfsPath]);

  const uploadFile = useCallback(async (file: File) => {
    setUploading(true);
    setUploadError(null);
    setUploadingName(file.name);
    setUploadingSize(file.size);
    setUploadProgress(0);
    setUploadProcessLabel(null);
    setUploadProcessProgress(null);
    setUploadStage("uploading");
    const meter = createUploadMeter();
    uploadMeterRef.current = meter;
    const initialTotal = file.size > 0 ? file.size : 0;
    setUploadMetrics({
      loaded: 0,
      total: initialTotal,
      percent: 0,
      bytesPerSecond: null,
      etaSeconds: null,
    });
    let phase: "uploading" | "processing" = "uploading";
    try {
      const form = new FormData();
      form.append("file", file);
      const data = await uploadWithProgress<{
        file: UploadRecord;
        translation?: {
          ready: boolean;
          processing?: boolean;
          bookPath: string;
          chapters?: number;
          message: string;
          error?: string;
        };
      }>(
        "/api/upload",
        form,
        (loaded, total) => {
          const safeTotal = file.size > 0 ? file.size : total;
          const snapshot = meter.update(loaded, safeTotal);
          setUploadMetrics(snapshot);
          setUploadProgress(snapshot.percent);
        },
        () => {
          phase = "processing";
          const last = meter.snapshot();
          const finalTotal = file.size > 0 ? file.size : last.total;
          setUploadMetrics({
            loaded: finalTotal,
            total: finalTotal,
            percent: 100,
            bytesPerSecond: last.bytesPerSecond,
            etaSeconds: 0,
          });
          setUploadProgress(100);
          setUploadStage("processing");
          setUploadProcessLabel("正在保存文件…");
        },
      );
      setUploads((prev) => [
        data.file,
        ...prev.filter((item) => item.id !== data.file.id),
      ]);
      setLibraryCategory("uploads");
      setSelectedUploadId(data.file.id);
      setSelectedBookId(null);
      setExpandedBookId(data.file.id);
      const isTranslatable = [".epub", ".pdf", ".mobi", ".azw3"].includes(
        data.file.extension.toLowerCase(),
      );
      if (isTranslatable) {
        if (data.translation?.processing) {
          phase = "processing";
          setUploadStage("processing");
          setUploadProcessLabel(
            data.translation.message || "正在后台解析原文…",
          );
          setUploadProcessProgress(null);
          await waitForBookPreprocess(data.file.id, (book) => {
            setUploadProcessLabel(
              book.preprocess?.label ?? book.message ?? "正在解析原文…",
            );
            setUploadProcessProgress(book.preprocess?.progress ?? null);
          });
        } else if (data.translation && !data.translation.ready) {
          throw new Error(data.translation.error || "原文解析失败");
        }
        window.setTimeout(() => void refreshBooks(true), 150);
        window.setTimeout(() => void refreshBooks(true), 400);
        window.setTimeout(() => void refreshBooks(true), 1500);
        window.setTimeout(() => void refreshBooks(true), 4000);
      }
      setUploadDialogOpen(false);
      showPolishedToast({
        title: "上传成功",
        description: isTranslatable
          ? `${data.file.name} · 原文已解析，已自动通知大模型翻译为中文`
          : `${data.file.name} · ${formatBytes(data.file.size)}`,
        rimVariant: "success",
      });
    } catch (error) {
      const message = errorMessage(error);
      setUploadError(message);
      showPolishedToast({
        title: phase === "processing" ? "原文解析失败" : "上传失败",
        description: message,
        rimVariant: "destructive",
      });
    } finally {
      meter.reset();
      uploadMeterRef.current = null;
      setUploading(false);
      setUploadProgress(null);
      setUploadMetrics(null);
      setUploadStage("idle");
      setUploadProcessLabel(null);
      setUploadProcessProgress(null);
      setUploadingName(null);
      setUploadingSize(0);
    }
  }, [refreshBooks]);

  const removeUpload = useCallback(async (id: string) => {
    try {
      await api(`/api/uploads/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      setUploads((prev) => prev.filter((item) => item.id !== id));
      setExpandedBookId((prev) => (prev === id ? null : prev));
      setSelectedUploadId((prev) => (prev === id ? null : prev));
      setSelectedBookId((prev) => (prev === id ? null : prev));
      setActiveFile((prev) => (prev?.bookId === id ? null : prev));
      pendingProgressRef.current.delete(id);
      const nextProgress = { ...readingProgressRef.current };
      delete nextProgress[id];
      readingProgressRef.current = nextProgress;
      setReadingProgress(nextProgress);
      void refreshBooks(true);
      showPolishedToast({
        title: "已删除上传文件",
        description: id,
      });
    } catch (error) {
      showPolishedToast({
        title: "删除失败",
        description: errorMessage(error),
        rimVariant: "destructive",
      });
    }
  }, [refreshBooks]);

  const copyMcpEndpoint = useCallback(async () => {
    const endpoint = `${origin}/api/mcp`;
    try {
      await navigator.clipboard.writeText(endpoint);
      setCopiedMcp(true);
      window.setTimeout(() => setCopiedMcp(false), 2000);
      showPolishedToast({
        title: "已复制 MCP 地址",
        description: endpoint,
        rimVariant: "success",
      });
    } catch {
      showPolishedToast({
        title: "复制失败",
        description: "请手动选择并复制 MCP 地址",
        rimVariant: "destructive",
      });
    }
  }, [origin]);

  const bookById = useMemo(
    () => new Map(books.map((book) => [book.id, book])),
    [books],
  );

  const openGlossary = useCallback((bookId: string) => {
    setGlossaryBookId(bookId);
  }, []);
  const closeGlossary = useCallback(() => {
    setGlossaryBookId(null);
  }, []);
  const handleGlossaryCountChange = useCallback(
    (bookId: string, count: number) => {
      setGlossaryCounts((prev) => ({ ...prev, [bookId]: count }));
    },
    [],
  );

  const translationJobs = useMemo(() => {
    const jobs = new Map<
      string,
      {
        id: string;
        title: string;
        progress: number;
        translated: number;
        total: number;
        textLabel: string;
        imageLabel: string | null;
        imagePercent: number | null;
        message?: string;
      }
    >();
    for (const book of books) {
      if (book.status !== "translating") continue;
      const text = summarizeTextProgress(book);
      const images = summarizeImageProgress(book);
      jobs.set(book.id, {
        id: book.id,
        title: book.titleZh || book.title,
        progress: Math.max(0, Math.min(100, book.progress || 0)),
        translated: text.translated,
        total: text.total,
        textLabel: text.label,
        imageLabel: images.label,
        imagePercent: images.percent,
        message: book.message,
      });
    }
    for (const [id, busy] of Object.entries(translatingIds)) {
      if (!busy || jobs.has(id)) continue;
      const book = bookById.get(id);
      const upload = uploads.find((item) => item.id === id);
      const text = book
        ? summarizeTextProgress(book)
        : { translated: 0, total: 0, label: "正文 0/0 章" };
      const images = book
        ? summarizeImageProgress(book)
        : { label: null, percent: null };
      jobs.set(id, {
        id,
        title: book?.titleZh || book?.title || upload?.name || id,
        progress: Math.max(0, Math.min(100, book?.progress || 0)),
        translated: text.translated,
        total: text.total,
        textLabel: text.label,
        imageLabel: images.label,
        imagePercent: images.percent,
        message: book?.message ?? "正在启动翻译…",
      });
    }
    return Array.from(jobs.values());
  }, [books, translatingIds, bookById, uploads]);

  const openBook = useCallback(
    async (bookId: string) => {
      setSelectedBookId(bookId);
      setSelectedUploadId(
        uploads.some((upload) => upload.id === bookId) ? bookId : null,
      );
      setExpandedBookId(bookId);
      setReaderOpen(true);
      setMobileNavOpen(false);
      setMobileTocOpen(false);
      lastSidebarTocBookRef.current = null;
      setSidebarTocScrollTick((tick) => tick + 1);
      setTocJumpTick((tick) => tick + 1);
      const book = bookById.get(bookId);
      if (book?.status === "done") {
        const saved = readingProgressRef.current[bookId];
        const dir = `/library/${bookId}`;
        if (saved?.kind === "pdf" && book.sourceType === "pdf") {
          const variant: PdfVariant =
            saved.variant === "original" || !book.translatedPdfFile
              ? "original"
              : "translated";
          const target: ReaderHistoryEntry = {
            kind: "pdf",
            path: `${dir}/pdf`,
            variant,
          };
          resetReaderHistory([{ kind: "dir", path: dir }, target]);
          await applyReaderTarget(target);
          return;
        }
        if (saved?.kind === "chapter" && saved.chapterId) {
          const chapter = book.chapters.find(
            (item) => item.id === saved.chapterId,
          );
          if (chapter) {
            const target: ReaderHistoryEntry = {
              kind: "file",
              path: `${dir}/chapters/${chapter.id}.md`,
            };
            resetReaderHistory([{ kind: "dir", path: dir }, target]);
            await applyReaderTarget(target);
            return;
          }
        }
        await loadBookToc(bookId);
      } else {
        setActiveFile(null);
        setActivePdf(null);
      }
    },
    [
      applyReaderTarget,
      bookById,
      loadBookToc,
      resetReaderHistory,
      uploads,
    ],
  );

  const handleBookSelect = useCallback(
    (book: BookRecord) => {
      const isSame = expandedBookId === book.id;
      setSelectedBookId(book.id);
      setSelectedUploadId(null);
      setExpandedBookId(isSame ? null : book.id);
      setMobileNavOpen(false);
      setMobileTocOpen(false);
    },
    [expandedBookId],
  );

  const handleUploadSelect = useCallback(
    (upload: UploadRecord) => {
      const book = bookById.get(upload.id);
      const isSame = expandedBookId === upload.id;
      setSelectedUploadId(upload.id);
      setSelectedBookId(book ? book.id : null);
      setExpandedBookId(isSame ? null : upload.id);
      setMobileNavOpen(false);
      setMobileTocOpen(false);
    },
    [bookById, expandedBookId],
  );

  const openChapter = useCallback(
    (book: BookRecord, chapter: ChapterRecord, hit?: BookSearchHit) => {
      setSelectedBookId(book.id);
      setSelectedUploadId(null);
      setExpandedBookId(book.id);
      setReaderOpen(true);
      setMobileNavOpen(false);
      setMobileTocOpen(false);
      void visitReaderTarget({
        kind: "file",
        path: `/library/${book.id}/chapters/${chapter.id}.md`,
      }, hit);
    },
    [visitReaderTarget],
  );

  const openBookTocFile = useCallback(
    (book: BookRecord) => {
      setSelectedBookId(book.id);
      setSelectedUploadId(null);
      setReaderOpen(true);
      setMobileNavOpen(false);
      setMobileTocOpen(false);
      setTocJumpTick((tick) => tick + 1);
      void visitReaderTarget({
        kind: "file",
        path: `/library/${book.id}/toc.md`,
      });
    },
    [visitReaderTarget],
  );

  const openPdfReader = useCallback(
    (book: BookRecord, variant?: PdfVariant) => {
      const saved = readingProgressRef.current[book.id];
      const savedVariant =
        saved?.kind === "pdf" && saved.variant === "original"
          ? "original"
          : saved?.kind === "pdf" && saved.variant === "translated" && book.translatedPdfFile
            ? "translated"
            : null;
      const targetVariant: PdfVariant =
        variant ??
        savedVariant ??
        (book.translatedPdfFile ? "translated" : "original");
      setSelectedBookId(book.id);
      setSelectedUploadId(null);
      setExpandedBookId(book.id);
      setReaderOpen(true);
      setMobileNavOpen(false);
      setMobileTocOpen(false);
      void visitReaderTarget({
        kind: "pdf",
        path: `/library/${book.id}/pdf`,
        variant: targetVariant,
      });
    },
    [visitReaderTarget],
  );

  const navigateFromMarkdown = useCallback(
    (target: string) => {
      if (/^https?:\/\//i.test(target)) return;
      const baseDir = activeFile
        ? activeFile.path.split("/").slice(0, -1).join("/")
        : vfsPath;
      const resolved = target.startsWith("/")
        ? target
        : pathResolveVirtual(baseDir, target);
      void visitReaderTarget({ kind: "file", path: resolved });
    },
    [activeFile, vfsPath, visitReaderTarget],
  );

  const enterReaderFullscreen = useCallback(() => {
    setReaderFullscreen(true);
    const el = readerCardRef.current;
    if (el && !document.fullscreenElement) {
      try {
        void el.requestFullscreen?.().catch(() => undefined);
      } catch {
        // In-app overlay still works when native fullscreen is unavailable.
      }
    }
  }, []);

  const exitReaderFullscreen = useCallback(() => {
    setReaderFullscreen(false);
    if (document.fullscreenElement) {
      try {
        void document.exitFullscreen?.().catch(() => undefined);
      } catch {
        // ignore
      }
    }
  }, []);

  const toggleReaderFullscreen = useCallback(() => {
    if (readerFullscreen) exitReaderFullscreen();
    else enterReaderFullscreen();
  }, [readerFullscreen, enterReaderFullscreen, exitReaderFullscreen]);

  const closeReader = useCallback(() => {
    captureChapterProgress(true);
    exitReaderFullscreen();
    fileRequestRef.current?.abort();
    fileRequestRef.current = null;
    setFileLoading(false);
    setChapterSearchHit(undefined);
    setReaderOpen(false);
    setMobileTocOpen(false);
    setMobileNavOpen(false);
  }, [captureChapterProgress, exitReaderFullscreen]);

  useEffect(() => {
    const onChange = () => {
      if (!document.fullscreenElement) setReaderFullscreen(false);
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  useEffect(() => {
    if (!readerFullscreen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [readerFullscreen]);

  useEffect(() => {
    const el = readerScrollRef.current;
    const file = activeFile;
    if (!el || !file) return;
    const saved = file.chapterId
      ? readingProgressRef.current[file.bookId]
      : undefined;
    const ratio =
      saved &&
      saved.kind === "chapter" &&
      saved.chapterId === file.chapterId
        ? Math.min(1, Math.max(0, saved.scrollRatio ?? 0))
        : 0;
    const applyScroll = () => {
      const match = el.querySelector<HTMLElement>("[data-reader-search-match]");
      if (match) {
        el.scrollTop += match.getBoundingClientRect().top - el.getBoundingClientRect().top - el.clientHeight / 3;
        return;
      }
      const max = el.scrollHeight - el.clientHeight;
      el.scrollTop = ratio > 0 && max > 0 ? Math.round(max * ratio) : 0;
    };
    applyScroll();
    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      applyScroll();
      raf2 = window.requestAnimationFrame(applyScroll);
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
    };
  }, [activeFile, chapterSearchHit, fileLoading, readerOpen]);

  const activeTocProgressTarget =
    activeFile && activeFile.name === "toc.md" && !activeFile.chapterId
      ? (() => {
          const saved = readingProgress[activeFile.bookId];
          return saved?.kind === "chapter"
            ? `/library/${activeFile.bookId}/chapters/${saved.chapterId}.md`
            : undefined;
        })()
      : undefined;

  useEffect(() => {
    if (!activeTocProgressTarget) return;
    const el = readerScrollRef.current;
    if (!el) return;
    let raf2 = 0;
    const scrollToProgressLink = () => {
      const link = progressLinkRef.current;
      if (!link || !el.contains(link)) return;
      const elRect = el.getBoundingClientRect();
      const linkRect = link.getBoundingClientRect();
      const targetTop =
        el.scrollTop +
        (linkRect.top - elRect.top) -
        el.clientHeight / 2 +
        linkRect.height / 2;
      el.scrollTop = Math.max(0, Math.round(targetTop));
    };
    scrollToProgressLink();
    const raf1 = window.requestAnimationFrame(() => {
      scrollToProgressLink();
      raf2 = window.requestAnimationFrame(scrollToProgressLink);
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
    };
  }, [activeFile?.path, activeTocProgressTarget, tocJumpTick]);

  useEffect(() => {
    if (!expandedBookId) {
      lastSidebarTocBookRef.current = null;
      return;
    }
    // Only auto-scroll the sidebar TOC once when a book is opened; clicking
    // TOC entries or the toc.md button must not move the sidebar scrollbar.
    if (lastSidebarTocBookRef.current === expandedBookId) return;
    const saved = readingProgress[expandedBookId];
    if (saved?.kind !== "chapter" || !saved.chapterId) return;
    const container = document.querySelector<HTMLElement>(
      `[data-book-toc="${expandedBookId}"]`,
    );
    const item = container?.querySelector<HTMLElement>('[data-last-read="true"]');
    const scroller = item?.closest<HTMLElement>(".vfs-scroll");
    if (!item || !scroller) return;
    lastSidebarTocBookRef.current = expandedBookId;
    const scrollerRect = scroller.getBoundingClientRect();
    const itemRect = item.getBoundingClientRect();
    const targetTop =
      scroller.scrollTop +
      (itemRect.top - scrollerRect.top) -
      scroller.clientHeight / 2 +
      itemRect.height / 2;
    scroller.scrollTop = Math.max(0, Math.round(targetTop));
  }, [expandedBookId, readingProgress, sidebarTocScrollTick]);

  const activeReaderBookId = activeFile?.bookId ?? activePdf?.bookId ?? null;
  const activeBook = activeReaderBookId
    ? (bookById.get(activeReaderBookId) ?? null)
    : null;
  activeFileRef.current = activeFile;
  activeBookRef.current = activeBook;
  activePdfRef.current = activePdf;

  useEffect(() => {
    if (!activeFile?.chapterId || !activeBook) return;
    const chapterIndex = activeBook.chapters.findIndex(
      (chapter) => chapter.id === activeFile.chapterId,
    );
    if (chapterIndex < 0) return;
    const saved = readingProgressRef.current[activeBook.id];
    const ratio =
      saved &&
      saved.kind === "chapter" &&
      saved.chapterId === activeFile.chapterId
        ? Math.min(1, Math.max(0, saved.scrollRatio ?? 0))
        : 0;
    const total = activeBook.chapters.length || 1;
    const percent = Math.min(100, ((chapterIndex + ratio) / total) * 100);
    const chapter = activeBook.chapters[chapterIndex];
    queueReadingProgress({
      bookId: activeBook.id,
      kind: "chapter",
      chapterId: activeFile.chapterId,
      chapterIndex,
      chapterTitle: activeFile.chapterTitle ?? chapter.title,
      scrollRatio: ratio,
      percent: Math.round(percent * 100) / 100,
      updatedAt: new Date().toISOString(),
    });
  }, [activeFile?.path, activeFile?.chapterId, activeBook, queueReadingProgress]);
  const activeChapterIndex =
    activeFile?.chapterId && activeBook
      ? activeBook.chapters.findIndex((chapter) => chapter.id === activeFile.chapterId)
      : -1;
  const prevChapter =
    activeBook && activeChapterIndex > 0
      ? activeBook.chapters[activeChapterIndex - 1]
      : null;
  const nextChapter =
    activeBook &&
    activeChapterIndex >= 0 &&
    activeChapterIndex < activeBook.chapters.length - 1
      ? activeBook.chapters[activeChapterIndex + 1]
      : null;

  const goToChapter = useCallback(
    (chapter: ChapterRecord | null) => {
      if (!chapter || !activeFile) return;
      void visitReaderTarget({
        kind: "file",
        path: `/library/${activeFile.bookId}/chapters/${chapter.id}.md`,
      });
    },
    [activeFile, visitReaderTarget],
  );

  const goHistoryRef = useRef(goHistory);
  goHistoryRef.current = goHistory;
  const prevChapterRef = useRef(prevChapter);
  prevChapterRef.current = prevChapter;
  const nextChapterRef = useRef(nextChapter);
  nextChapterRef.current = nextChapter;

  useEffect(() => {
    if (
      !uploadDialogOpen &&
      !mcpDialogOpen &&
      !helpOpen &&
      !mobileNavOpen &&
      !mobileTocOpen
    ) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (mobileNavOpen || mobileTocOpen) {
        event.preventDefault();
        setMobileNavOpen(false);
        setMobileTocOpen(false);
        return;
      }
      event.preventDefault();
      if (helpOpen) setHelpOpen(false);
      if (uploadDialogOpen && !uploading) setUploadDialogOpen(false);
      setMcpDialogOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    uploadDialogOpen,
    mcpDialogOpen,
    helpOpen,
    mobileNavOpen,
    mobileTocOpen,
    uploading,
  ]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (uploadDialogOpen || mcpDialogOpen || helpOpen || chapterEdit || glossaryBookId) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (
        event.key === "?" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        event.preventDefault();
        setHelpOpen(true);
        return;
      }
      if (event.key === "Escape" && readerFullscreen) {
        event.preventDefault();
        exitReaderFullscreen();
        return;
      }
      if (event.altKey && event.key === "ArrowLeft") {
        event.preventDefault();
        void goHistoryRef.current(-1);
        return;
      }
      if (event.altKey && event.key === "ArrowRight") {
        event.preventDefault();
        void goHistoryRef.current(1);
        return;
      }
      if (readerFullscreen && event.key === "ArrowLeft" && !event.altKey) {
        event.preventDefault();
        if (activePdf) pdfReaderRef.current?.prevPage();
        else goToChapter(prevChapterRef.current);
        return;
      }
      if (readerFullscreen && event.key === "ArrowRight" && !event.altKey) {
        event.preventDefault();
        if (activePdf) pdfReaderRef.current?.nextPage();
        else goToChapter(nextChapterRef.current);
        return;
      }
      if (
        (event.key === "f" || event.key === "F") &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        readerOpen &&
        (activeFile || activePdf)
      ) {
        event.preventDefault();
        if (readerFullscreen) exitReaderFullscreen();
        else enterReaderFullscreen();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    uploadDialogOpen,
    mcpDialogOpen,
    helpOpen,
    chapterEdit,
    glossaryBookId,
    readerOpen,
    readerFullscreen,
    activeFile,
    activePdf,
    exitReaderFullscreen,
    enterReaderFullscreen,
    goToChapter,
  ]);

  const copyVfsPath = useCallback(async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedVfsPath(true);
      window.setTimeout(() => setCopiedVfsPath(false), 1800);
      showPolishedToast({
        title: "已复制虚拟路径",
        description: value,
        rimVariant: "success",
      });
    } catch {
      showPolishedToast({
        title: "复制失败",
        description: "请手动选择并复制路径",
        rimVariant: "destructive",
      });
    }
  }, []);

  const mcpEndpoint = `${origin || ""}/api/mcp`;

  const selectedUpload = selectedUploadId
    ? (uploads.find((upload) => upload.id === selectedUploadId) ?? null)
    : null;
  const selectedBook = selectedBookId
    ? (bookById.get(selectedBookId) ?? null)
    : null;
  const detailBook =
    selectedBook ??
    (selectedUpload ? (bookById.get(selectedUpload.id) ?? null) : null);
  const detailUpload =
    selectedUpload ??
    (selectedBook
      ? (uploads.find((upload) => upload.id === selectedBook.id) ?? null)
      : null);
  // While reading, the middle column focuses only on the current book.
  const readingBook = activeBook ?? detailBook ?? null;
  const readingUpload = readingBook
    ? (uploads.find((upload) => upload.id === readingBook.id) ?? null)
    : detailUpload;

  const renderListPlaceholder = (loadingNow: boolean, emptyText: string) => (
    <div
      role="status"
      aria-live="polite"
      data-list-placeholder
      className="flex flex-col items-center justify-center gap-2 px-4 py-10 text-center text-xs text-muted-foreground"
    >
      {loadingNow ? (
        <>
          <RefreshCw className="size-4 animate-spin text-emerald-600" />
          <span>正在加载…</span>
        </>
      ) : (
        <span>{emptyText}</span>
      )}
    </div>
  );

  const renderBookStatus = (book: BookRecord) => (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium",
        book.status === "done"
          ? "border-emerald-200 bg-emerald-50 text-emerald-700"
          : book.status === "error"
            ? "border-red-200 bg-red-50 text-red-600"
            : "border-amber-200 bg-amber-50 text-amber-700",
      )}
    >
      {book.status === "done"
        ? `${book.chapters.length} 章`
        : book.status === "error"
          ? "失败"
          : `${book.progress}%`}
    </span>
  );

  const renderBookReadingProgress = (bookId: string) => {
    const progress = readingProgress[bookId];
    if (!progress) return null;
    const percent = Math.max(0, Math.min(100, progress.percent || 0));
    const label =
      progress.kind === "pdf"
        ? `第 ${progress.page ?? 1}${progress.pageCount ? ` / ${progress.pageCount}` : ""} 页`
        : progress.chapterTitle
          ? `读至 ${progress.chapterTitle}`
          : "阅读中";
    return (
      <div className="space-y-1 pt-0.5">
        <div className="flex items-center justify-between gap-1 text-[10px] text-muted-foreground">
          <span className="min-w-0 truncate">{label}</span>
          <span className="shrink-0 font-mono tabular-nums text-emerald-700">
            {formatReadingPercent(percent)}%
          </span>
        </div>
        <div className="h-1 overflow-hidden rounded-full bg-muted">
          <div
            className="h-full rounded-full bg-emerald-400 transition-[width]"
            style={{ width: `${Math.max(percent > 0 ? 2 : 0, percent)}%` }}
          />
        </div>
      </div>
    );
  };

  const renderBookToc = (book: BookRecord, fill = false) => (
    <BookToc
      key={book.id}
      book={book}
      fill={fill}
      activeFilePath={activeFile?.path ?? null}
      activePdfBookId={activePdf?.bookId ?? null}
      readingProgress={readingProgress[book.id] ?? null}
      onOpenPdf={openPdfReader}
      onOpenTocFile={openBookTocFile}
      onOpenChapter={(targetBook, chapter) => {
        setMobileTocOpen(false);
        openChapter(targetBook, chapter);
      }}
      onOpenSearchHit={(targetBook, hit) => {
        const chapter = targetBook.chapters.find((chapter) => chapter.id === hit.chapterId);
        if (!chapter) return;
        setMobileTocOpen(false);
        openChapter(targetBook, chapter, hit);
      }}
    />
  );

  /* ----------------------------- render --------------------------- */

  const uploadSpeedText = uploadMetrics
    ? formatUploadSpeed(uploadMetrics.bytesPerSecond)
    : "";
  const uploadEtaText =
    uploadMetrics && uploadMetrics.bytesPerSecond != null
      ? formatEta(uploadMetrics.etaSeconds)
      : "";
  const uploadLoadedBytes = uploadMetrics?.loaded ?? 0;
  const uploadTotalBytes =
    uploadMetrics && uploadMetrics.total > 0
      ? uploadMetrics.total
      : uploadingSize;

  const showMinimizedProgressBar =
    translationJobs.length > 0 && progressMinimized;
  const averageProgress =
    translationJobs.length > 0
      ? Math.round(
          translationJobs.reduce((sum, job) => sum + job.progress, 0) /
            translationJobs.length,
        )
      : 0;

  return (
    <div
      className={cn(
        "relative flex h-dvh w-screen flex-col overflow-hidden bg-background",
        showMinimizedProgressBar && "pb-11",
      )}
    >
      {/* Background */}
      <div className="pointer-events-none fixed inset-0 -z-10 overflow-hidden bg-background">
        <div className="absolute -top-24 -left-20 size-72 rounded-full bg-emerald-100/70" />
        <div className="absolute top-36 -right-24 size-80 rounded-full bg-sky-100/60" />
        <div className="absolute bottom-8 left-1/3 size-64 rounded-full bg-amber-50/70" />
      </div>

      <PolishedToaster position="top-right" theme="light" />

      {/* Mobile top bar */}
      <header
        data-mobile-bar
        className="flex shrink-0 items-center gap-1.5 border-b border-border/70 bg-card/85 px-2 py-1.5 lg:hidden"
      >
        <button
          type="button"
          onClick={() => setMobileNavOpen(true)}
          aria-label="打开书库分类"
          aria-expanded={mobileNavOpen}
          title="书库分类"
          className="inline-flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-border/80 bg-card/70 text-foreground transition-colors hover:bg-muted"
        >
          <Menu className="size-4" />
        </button>
        <div className="min-w-0 flex-1 px-1">
          <p className="truncate text-xs font-semibold">
            {readerOpen
              ? activeFile
                ? (activeFile.chapterTitle ?? activeFile.displayName)
                : activePdf
                  ? (activeBook?.titleZh ?? activeBook?.title ?? "PDF 阅读器")
                  : (detailBook?.titleZh ?? detailUpload?.name ?? "阅读")
              : libraryCategory === "uploads"
                ? "上传的书籍"
                : "翻译过的书籍"}
          </p>
          <p className="truncate text-[10px] text-muted-foreground">
            {readerOpen
              ? readingBook
                ? `${readingBook.titleZh} · ${readingBook.chapters.length} 章`
                : "阅读"
              : "书译 · 上传 · 译书 · MCP"}
          </p>
        </div>
        {readerOpen ? (
          <button
            type="button"
            onClick={() => setMobileTocOpen(true)}
            aria-label="打开书籍目录"
            aria-expanded={mobileTocOpen}
            title="目录"
            className="inline-flex h-10 shrink-0 cursor-pointer items-center gap-1 rounded-xl border border-emerald-200 bg-emerald-50 px-2.5 text-[11px] font-medium text-emerald-700 transition-colors hover:bg-emerald-100"
          >
            <ListTree className="size-4" />
            目录
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => setUploadDialogOpen(true)}
          aria-label="上传文件"
          title="上传文件"
          className="inline-flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-border/80 bg-card/70 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <Upload className="size-4" />
        </button>
        <button
          type="button"
          onClick={() => setHelpOpen(true)}
          aria-label="快捷键与帮助"
          title="快捷键与帮助（?）"
          className="inline-flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-border/80 bg-card/70 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <HelpCircle className="size-4" />
        </button>
      </header>

      {mobileNavOpen || mobileTocOpen ? (
        <div
          className="fixed inset-0 z-[80] bg-foreground/25 backdrop-blur-sm lg:hidden"
          aria-hidden="true"
          data-mobile-backdrop
          onClick={() => {
            setMobileNavOpen(false);
            setMobileTocOpen(false);
          }}
        />
      ) : null}

      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col overflow-hidden lg:grid lg:grid-rows-[minmax(0,1fr)]",
          readerOpen
            ? "lg:grid-cols-[220px_340px_minmax(0,1fr)] xl:grid-cols-[240px_380px_minmax(0,1fr)]"
            : "lg:grid-cols-[220px_minmax(0,1fr)] xl:grid-cols-[240px_minmax(0,1fr)]",
        )}
      >
        {/* Left column: categories and actions */}
        <aside
          data-mobile-nav
          aria-label="书库分类与操作"
          className={cn(
            "fixed inset-y-0 left-0 z-[90] flex min-h-0 w-[84vw] max-w-[300px] flex-col border-r border-border/70 bg-muted shadow-xl transition-transform duration-200 lg:static lg:inset-auto lg:z-auto lg:w-auto lg:max-w-none lg:translate-x-0 lg:border-b-0 lg:bg-muted/25 lg:shadow-none",
            mobileNavOpen ? "translate-x-0" : "-translate-x-full",
          )}
        >
          <div className="flex shrink-0 items-center gap-2.5 border-b border-border/60 bg-card/60 px-3 py-2.5">
            <div className="relative flex size-8 shrink-0 items-center justify-center rounded-xl border border-emerald-200 bg-emerald-50 text-emerald-600 shadow-sm">
              <BookOpen className="size-4" />
              <span className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full border-2 border-card bg-emerald-500" />
            </div>
            <div className="min-w-0 flex-1 leading-tight">
              <p className="text-sm font-semibold tracking-tight">书译</p>
              <p className="truncate text-[10px] text-muted-foreground">
                上传 · 译书 · MCP
              </p>
            </div>
            <HaloBadge
              variant={health?.ok ? "default" : "destructive"}
              live={Boolean(health?.ok)}
              className="hidden px-2 py-0.5 text-[10px] sm:inline-flex"
            >
              {health?.ok ? "在线" : health ? "离线" : "…"}
            </HaloBadge>
            <button
              type="button"
              onClick={() => {
                setHelpOpen(true);
                setMobileNavOpen(false);
              }}
              aria-label="快捷键与帮助"
              title="快捷键与帮助（?）"
              className="hidden size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border/80 bg-card/70 text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground lg:inline-flex"
            >
              <HelpCircle className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setMobileNavOpen(false)}
              aria-label="关闭书库分类"
              className="inline-flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-border/80 bg-card/70 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground lg:hidden"
            >
              <X className="size-4" />
            </button>
          </div>

          <div className="shrink-0 border-b border-border/50 px-2 py-2">
            <p className="px-1.5 pb-1 text-[10px] font-semibold tracking-wider text-muted-foreground">
              书库分类
            </p>
            <nav className="space-y-0.5">
              <button
                type="button"
                onClick={() => {
                  setLibraryCategory("uploads");
                  setMobileNavOpen(false);
                }}
                className={cn(
                  "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors",
                  libraryCategory === "uploads"
                    ? "bg-emerald-100/80 font-semibold text-emerald-900"
                    : "text-foreground/80 hover:bg-muted/70",
                )}
              >
                <Upload className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 truncate">上传的书籍</span>
                <span
                  className={cn(
                    "rounded-full px-1.5 py-0.5 font-mono text-[10px]",
                    libraryCategory === "uploads"
                      ? "bg-emerald-200/70 text-emerald-800"
                      : "bg-muted text-muted-foreground",
                  )}
                >
                  {uploads.length}
                </span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setLibraryCategory("translated");
                  setMobileNavOpen(false);
                }}
                className={cn(
                  "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors",
                  libraryCategory === "translated"
                    ? "bg-emerald-100/80 font-semibold text-emerald-900"
                    : "text-foreground/80 hover:bg-muted/70",
                )}
              >
                <BookOpen className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 truncate">翻译过的书籍</span>
                <span
                  className={cn(
                    "rounded-full px-1.5 py-0.5 font-mono text-[10px]",
                    libraryCategory === "translated"
                      ? "bg-emerald-200/70 text-emerald-800"
                      : "bg-muted text-muted-foreground",
                  )}
                >
                  {books.length}
                </span>
              </button>
            </nav>
          </div>

          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2.5">
            <div className="rounded-xl border border-border/70 bg-card/60 p-2.5 text-[11px]">
              <div className="flex items-center justify-between py-0.5">
                <span className="text-muted-foreground">上传文件</span>
                <span className="font-mono font-medium">{uploads.length}</span>
              </div>
              <div className="flex items-center justify-between py-0.5">
                <span className="text-muted-foreground">已完成译书</span>
                <span className="font-mono font-medium">
                  {books.filter((book) => book.status === "done").length}
                </span>
              </div>
              <div className="flex items-center justify-between py-0.5">
                <span className="text-muted-foreground">翻译中</span>
                <span
                  className={cn(
                    "font-mono font-medium",
                    translationJobs.length > 0 && "text-amber-700",
                  )}
                >
                  {translationJobs.length}
                </span>
              </div>
            </div>

            {translationJobs.length > 0 ? (
              <button
                type="button"
                onClick={() => setProgressMinimized((value) => !value)}
                title={
                  progressMinimized ? "展开翻译进度" : "缩小到底部栏"
                }
                className="flex w-full cursor-pointer items-center gap-2 rounded-xl border border-amber-200/80 bg-amber-50/70 px-2.5 py-2 text-left text-[11px] text-amber-800 transition-colors hover:bg-amber-50"
              >
                <span className="relative flex size-2 shrink-0">
                  <span className="absolute inline-flex size-full animate-ping rounded-full bg-amber-400 opacity-60" />
                  <span className="relative inline-flex size-2 rounded-full bg-amber-500" />
                </span>
                <span className="min-w-0 flex-1 truncate">
                  翻译中 {translationJobs.length} 本
                </span>
                <span className="font-mono font-medium">
                  {averageProgress}%
                </span>
                {progressMinimized ? (
                  <ChevronUp className="size-3.5 shrink-0" />
                ) : (
                  <ChevronDown className="size-3.5 shrink-0" />
                )}
              </button>
            ) : null}

            <p className="px-1 text-[10px] leading-relaxed text-muted-foreground">
              在中间栏浏览书籍卡片，点击「阅读」进入三栏阅读。翻译进度会显示在右下角浮动层，可随时缩小到底部栏。
            </p>
          </div>

          {readerOpen && (readingBook || readingUpload) ? (
            <div className="shrink-0 border-t border-border/60 bg-card/40 p-2.5">
              {readingBook ? (
                <div className="flex flex-col items-center gap-2 text-center">
                  <img
                    src={`/api/books/${readingBook.id}/cover`}
                    alt={`${readingBook.titleZh} 封面`}
                    className="aspect-[2/3] w-24 rounded-lg border border-border/70 bg-muted/40 object-cover shadow-sm"
                  />
                  <div className="w-full min-w-0 space-y-0.5">
                    <p className="line-clamp-2 text-[11px] leading-snug font-semibold">
                      {readingBook.titleZh}
                    </p>
                    <p className="line-clamp-2 text-[10px] leading-relaxed text-muted-foreground">
                      原书名：{readingBook.title}
                    </p>
                    <p className="line-clamp-2 text-[10px] leading-relaxed text-muted-foreground">
                      原作者：{readingBook.author ?? "未知"}
                      {readingBook.authorZh && readingBook.authorZh !== readingBook.author
                        ? `（${readingBook.authorZh}）`
                        : ""}
                    </p>
                    <div className="flex flex-wrap items-center justify-center gap-1 pt-0.5">
                      {renderBookStatus(readingBook)}
                    </div>
                    <div className="pt-1">
                      <BookProgressBreakdown book={readingBook} compact center />
                    </div>
                    {readingProgress[readingBook.id] ? (
                      <div className="space-y-1 pt-1.5 text-left">
                        <div className="flex items-center justify-between gap-1 text-[10px] text-muted-foreground">
                          <span>阅读进度</span>
                          <span className="font-mono tabular-nums text-emerald-700">
                            {formatReadingPercent(
                              readingProgress[readingBook.id].percent,
                            )}
                            %
                          </span>
                        </div>
                        <div className="h-1 overflow-hidden rounded-full bg-muted">
                          <div
                            className="h-full rounded-full bg-emerald-400"
                            style={{
                              width: `${Math.max(
                                readingProgress[readingBook.id].percent > 0
                                  ? 2
                                  : 0,
                                Math.min(
                                  100,
                                  readingProgress[readingBook.id].percent || 0,
                                ),
                              )}%`,
                            }}
                          />
                        </div>
                        <p className="truncate text-[10px] text-muted-foreground">
                          {readingProgress[readingBook.id].kind === "pdf"
                            ? `第 ${readingProgress[readingBook.id].page ?? 1}${
                                readingProgress[readingBook.id].pageCount
                                  ? ` / ${readingProgress[readingBook.id].pageCount}`
                                  : ""
                              } 页`
                            : readingProgress[readingBook.id].chapterTitle
                              ? `读至：${readingProgress[readingBook.id].chapterTitle}`
                              : "阅读中"}
                        </p>
                      </div>
                    ) : null}
                  </div>
                  {readingBook.status === "error" ? (
                    <div className="w-full space-y-1.5 rounded-lg border border-destructive/40 bg-destructive/10 px-2 py-1.5">
                      <p className="text-[10px] text-destructive">
                        {readingBook.message ?? "翻译失败"}
                      </p>
                      <button
                        type="button"
                        onClick={() => void startTranslation(readingBook.id)}
                        className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-border/80 bg-card px-2 text-[10px] font-medium text-foreground hover:bg-muted"
                      >
                        <Languages className="size-3" />
                        重试翻译
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : readingUpload ? (
                <div className="flex flex-col items-center gap-2 text-center">
                  <div className="flex aspect-[2/3] w-20 items-center justify-center rounded-lg border border-border/70 bg-muted/40 text-muted-foreground">
                    {fileIcon(readingUpload.name)}
                  </div>
                  <p className="line-clamp-2 w-full text-[10px] leading-snug font-medium break-all">
                    {readingUpload.name}
                  </p>
                  {[".epub", ".pdf", ".mobi", ".azw3"].includes(
                    readingUpload.extension.toLowerCase(),
                  ) ? (
                    translatingIds[readingUpload.id] ? (
                      <span className="text-[10px] text-muted-foreground">
                        正在启动翻译…
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void startTranslation(readingUpload.id)}
                        className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 text-[10px] font-medium text-emerald-700 transition-colors hover:bg-emerald-100"
                      >
                        <Languages className="size-3" />
                        翻译为中文
                      </button>
                    )
                  ) : (
                    <p className="text-[10px] text-muted-foreground">
                      非 EPUB / PDF / MOBI / AZW3 文件
                    </p>
                  )}
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="shrink-0 space-y-2 border-t border-border/60 bg-card/40 p-2.5">
            <HaloButton
              type="button"
              className="w-full"
              onClick={() => {
                setMobileNavOpen(false);
                setUploadDialogOpen(true);
              }}
            >
              <Upload className="size-4" />
              上传文件
            </HaloButton>
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setMobileNavOpen(false);
                  setMcpDialogOpen(true);
                }}
                className="inline-flex h-7 cursor-pointer items-center justify-center gap-1 rounded-md border border-border/80 bg-card/70 px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground"
              >
                <Sparkles className="size-3" />
                MCP 接口
              </button>
              <button
                type="button"
                onClick={() => void copyVfsPath("/library")}
                title="复制 /library"
                aria-label="复制 /library"
                className="inline-flex h-7 cursor-pointer items-center justify-center gap-1 rounded-md border border-border/80 bg-card/70 px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground"
              >
                {copiedVfsPath ? (
                  <Check className="size-3" />
                ) : (
                  <Copy className="size-3" />
                )}
                /library
              </button>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  void refreshUploads();
                  void refreshBooks();
                  void refreshReadingProgress();
                  void loadVfs(vfsPath);
                }}
                className="inline-flex h-7 flex-1 cursor-pointer items-center justify-center gap-1 rounded-md border border-border/80 bg-card/70 text-[11px] font-medium text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground"
              >
                <RefreshCw
                  className={cn(
                    "size-3",
                    (booksLoading || uploadsLoading) && "animate-spin",
                  )}
                />
                刷新
              </button>
              <a
                href="https://github.com/OpenSelena/libreget"
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-7 flex-1 items-center justify-center gap-1 rounded-md border border-border/80 bg-card/70 text-[11px] font-medium text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground"
              >
                <Code2 className="size-3" />
                源码
              </a>
            </div>
          </div>
        </aside>

        {/* Middle column: books in the selected category */}
        <section
          data-mobile-toc={readerOpen ? "true" : undefined}
          aria-label={readerOpen ? "书籍目录" : "书籍列表"}
          className={cn(
            "min-h-0 flex-col border-border/70 bg-card/50 lg:flex lg:border-r lg:border-b-0",
            readerOpen
              ? cn(
                  "fixed inset-y-0 left-0 z-[90] flex w-[88vw] max-w-[360px] flex-col border-r bg-card shadow-xl transition-transform duration-200 lg:static lg:inset-auto lg:z-auto lg:w-auto lg:max-w-none lg:translate-x-0 lg:shadow-none",
                  mobileTocOpen ? "translate-x-0" : "-translate-x-full",
                )
              : "flex flex-1 overflow-hidden lg:max-h-none",
          )}
        >
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-muted/30 px-3 py-2">
            {readerOpen ? (
              <>
                <div className="min-w-0">
                  <p className="truncate text-xs font-semibold">书籍目录</p>
                  <p className="truncate text-[10px] text-muted-foreground">
                    {readingBook
                      ? `${readingBook.titleZh} · ${readingBook.chapters.length} 章${
                          readingProgress[readingBook.id]
                            ? ` · 已读 ${formatReadingPercent(
                                readingProgress[readingBook.id].percent,
                              )}%`
                            : ""
                        }`
                      : readingUpload
                        ? readingUpload.name
                        : "选择一本书开始阅读"}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setMobileTocOpen(false)}
                    aria-label="关闭目录"
                    className="inline-flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-border/80 bg-card/70 text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground lg:hidden"
                  >
                    <X className="size-4" />
                  </button>
                  <button
                    type="button"
                    onClick={closeReader}
                    title="返回书库"
                    className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border/80 bg-card/70 px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground"
                  >
                    <ChevronLeft className="size-3.5" />
                    书库
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="min-w-0">
                  <p className="truncate text-xs font-semibold">
                    {libraryCategory === "uploads"
                      ? "上传的书籍"
                      : "翻译过的书籍"}
                  </p>
                  <p className="text-[10px] text-muted-foreground">
                    {libraryCategory === "uploads" ? uploads.length : books.length}{" "}
                    本 · 点击「阅读」进入三栏阅读
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {libraryCategory === "uploads" ? (
                    <button
                      type="button"
                      onClick={() => setUploadDialogOpen(true)}
                      aria-label="上传文件"
                      title="上传文件"
                      className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md border border-border/80 bg-card/70 text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground"
                    >
                      <Upload className="size-3.5" />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => {
                      void refreshUploads(true);
                      void refreshBooks(true);
                      void refreshReadingProgress();
                    }}
                    aria-label="刷新列表"
                    title="刷新列表"
                    className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md border border-border/80 bg-card/70 text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground"
                  >
                    <RefreshCw
                      className={cn(
                        "size-3.5",
                        (booksLoading || uploadsLoading) && "animate-spin",
                      )}
                    />
                  </button>
                </div>
              </>
            )}
          </div>
          {!readerOpen ? (
            <div className="vfs-scroll min-h-0 flex-1 overflow-y-auto p-3 sm:p-4">
              {libraryCategory === "translated" ? (
                books.length === 0 ? (
                  renderListPlaceholder(booksLoading, "还没有翻译过的书籍")
                ) : (
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-3">
                    {books.map((book) => {
                      const selected =
                        selectedBookId === book.id && !selectedUploadId;
                      return (
                        <article
                          key={book.id}
                          className={cn(
                            "flex flex-col overflow-hidden rounded-xl border bg-card/80 shadow-sm transition-all hover:-translate-y-0.5 hover:shadow-md",
                            selected
                              ? "border-emerald-300 ring-2 ring-emerald-200/70"
                              : "border-border/70",
                          )}
                        >
                          <button
                            type="button"
                            onClick={() => handleBookSelect(book)}
                            aria-label={`选择 ${book.titleZh}`}
                            className="block aspect-[2/3] w-full cursor-pointer overflow-hidden bg-muted/40"
                          >
                            <img
                              src={`/api/books/${book.id}/cover`}
                              alt={`${book.titleZh} 封面`}
                              loading="lazy"
                              className="h-full w-full object-cover"
                            />
                          </button>
                          <div className="flex flex-1 flex-col gap-1 p-2.5">
                            <p className="line-clamp-2 text-xs leading-snug font-semibold">
                              {book.titleZh}
                            </p>
                            <p className="truncate text-[10px] text-muted-foreground">
                              {book.authorZh || book.author || book.title}
                            </p>
                            {renderBookReadingProgress(book.id)}
                            <BookProgressBreakdown book={book} compact />
                            <div className="mt-auto flex items-center justify-between gap-1.5 pt-1.5">
                              {renderBookStatus(book)}
                              {book.status === "done" ? (
                                <div className="flex shrink-0 items-center gap-1">
                                  {book.sourceType === "pdf" ? (
                                    <button
                                      type="button"
                                      onClick={() => openPdfReader(book)}
                                      title="阅读版式 PDF"
                                      aria-label={`阅读 ${book.titleZh} PDF`}
                                      className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full border border-sky-200 bg-sky-50 px-2 text-[11px] font-medium text-sky-700 transition-colors hover:bg-sky-100"
                                    >
                                      <FileText className="size-3" />
                                      PDF
                                    </button>
                                  ) : null}
                                  <button
                                    type="button"
                                    onClick={() => void openBook(book.id)}
                                    className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 text-[11px] font-medium text-emerald-700 transition-colors hover:bg-emerald-100"
                                  >
                                    <BookOpen className="size-3" />
                                    阅读
                                  </button>
                                </div>
                              ) : book.status === "error" ? (
                                <button
                                  type="button"
                                  onClick={() => void startTranslation(book.id)}
                                  className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full border border-border/80 bg-card px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted"
                                >
                                  <Languages className="size-3" />
                                  重试
                                </button>
                              ) : (
                                <span className="text-[10px] text-muted-foreground">
                                  翻译中…
                                </span>
                              )}
                            </div>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )
              ) : uploads.length === 0 ? (
                renderListPlaceholder(uploadsLoading, "还没有上传的书籍")
              ) : (
                <div className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-3">
                  {uploads.map((upload) => {
                    const book = bookById.get(upload.id);
                    const selected = selectedUploadId === upload.id;
                    const isTranslatable = [".epub", ".pdf", ".mobi", ".azw3"].includes(
                      upload.extension.toLowerCase(),
                    );
                    const busy =
                      Boolean(translatingIds[upload.id]) ||
                      book?.status === "translating";
                    return (
                      <article
                        key={upload.id}
                        className={cn(
                          "flex flex-col overflow-hidden rounded-xl border bg-card/80 shadow-sm transition-all hover:-translate-y-0.5 hover:shadow-md",
                          selected
                            ? "border-emerald-300 ring-2 ring-emerald-200/70"
                            : "border-border/70",
                        )}
                      >
                        <button
                          type="button"
                          onClick={() => handleUploadSelect(upload)}
                          aria-label={`选择 ${upload.name}`}
                          className="relative block aspect-[2/3] w-full cursor-pointer overflow-hidden bg-muted/40"
                        >
                          {book ? (
                            <img
                              src={`/api/books/${book.id}/cover`}
                              alt={`${book.titleZh} 封面`}
                              loading="lazy"
                              className="h-full w-full object-cover"
                            />
                          ) : (
                            <span className="flex h-full w-full items-center justify-center text-muted-foreground">
                              {fileIcon(upload.name)}
                            </span>
                          )}
                        </button>
                        <div className="flex flex-1 flex-col gap-1 p-2.5">
                          <p className="line-clamp-2 text-xs leading-snug font-semibold">
                            {book?.titleZh ?? upload.name}
                          </p>
                          <p className="truncate text-[10px] text-muted-foreground">
                            {upload.name}
                          </p>
                          {book ? renderBookReadingProgress(book.id) : null}
                          {book ? (
                            <BookProgressBreakdown book={book} compact />
                          ) : null}
                          <div className="mt-auto flex items-center justify-between gap-1.5 pt-1.5">
                            {book ? (
                              renderBookStatus(book)
                            ) : (
                              <span className="rounded-full border border-border/70 bg-card/70 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                                {upload.extension.replace(".", "").toUpperCase() ||
                                  "FILE"}
                              </span>
                            )}
                            {book?.status === "done" ? (
                              <div className="flex shrink-0 items-center gap-1">
                                {book.sourceType === "pdf" ? (
                                  <button
                                    type="button"
                                    onClick={() => openPdfReader(book)}
                                    title="阅读版式 PDF"
                                    aria-label={`阅读 ${book.titleZh} PDF`}
                                    className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full border border-sky-200 bg-sky-50 px-2 text-[11px] font-medium text-sky-700 transition-colors hover:bg-sky-100"
                                  >
                                    <FileText className="size-3" />
                                    PDF
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  onClick={() => void openBook(upload.id)}
                                  className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 text-[11px] font-medium text-emerald-700 transition-colors hover:bg-emerald-100"
                                >
                                  <BookOpen className="size-3" />
                                  阅读
                                </button>
                              </div>
                            ) : book?.status === "error" ? (
                              <button
                                type="button"
                                onClick={() => void startTranslation(upload.id)}
                                className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full border border-border/80 bg-card px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted"
                              >
                                <Languages className="size-3" />
                                重试
                              </button>
                            ) : isTranslatable ? (
                              busy ? (
                                <span className="text-[10px] text-muted-foreground">
                                  翻译中…
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => void startTranslation(upload.id)}
                                  className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 text-[11px] font-medium text-emerald-700 transition-colors hover:bg-emerald-100"
                                >
                                  <Languages className="size-3" />
                                  翻译
                                </button>
                              )
                            ) : null}
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
          <div
            className={cn(
              "vfs-scroll min-h-0 flex-1",
              readerOpen && readingBook && readingBook.chapters.length > 0
                ? "flex flex-col overflow-hidden"
                : "overflow-y-auto",
            )}
          >
            {readerOpen ? (
              readingBook ? (
                readingBook.chapters.length > 0 ? (
                  <div className="flex min-h-0 flex-1 flex-col p-3">
                    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border/70 bg-card/60">
                      <div className="flex shrink-0 items-center justify-between border-b border-border/60 px-3 py-2">
                        <span className="text-[11px] font-semibold text-muted-foreground">
                          目录
                        </span>
                        <span className="text-[10px] text-muted-foreground">
                          {readingBook.chapters.length} 章
                        </span>
                      </div>
                      <div className="flex min-h-0 flex-1 flex-col p-2">
                        {renderBookToc(readingBook, true)}
                      </div>
                    </div>
                  </div>
                ) : (
                  <p className="m-3 rounded-lg border border-border/70 bg-card/60 px-3 py-4 text-center text-[11px] text-muted-foreground">
                    {readingBook.message ?? "正在准备目录…"}
                  </p>
                )
              ) : readingUpload ? (
                <div className="px-4 py-10 text-center text-xs text-muted-foreground">
                  {readingUpload.id && bookById.get(readingUpload.id)
                    ? "正在准备目录…"
                    : "翻译完成后将在此显示目录"}
                </div>
              ) : (
                <div className="px-4 py-10 text-center text-xs text-muted-foreground">
                  在左栏底部查看书籍封面
                </div>
              )
            ) : libraryCategory === "translated" ? (
              books.length === 0 ? (
                renderListPlaceholder(booksLoading, "还没有翻译过的书籍")
              ) : (
                books.map((book) => {
                  const expanded = expandedBookId === book.id;
                  const selected =
                    selectedBookId === book.id && !selectedUploadId;
                  return (
                    <div
                      key={book.id}
                      className={cn(
                        "border-b border-border/50",
                        expanded && "bg-emerald-50/25",
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => handleBookSelect(book)}
                        className={cn(
                          "flex w-full cursor-pointer items-start gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-muted/50",
                          selected && "bg-emerald-50/70",
                        )}
                      >
                        <img
                          src={`/api/books/${book.id}/cover`}
                          alt=""
                          loading="lazy"
                          className="h-[54px] w-9 shrink-0 rounded border border-border/70 bg-muted/40 object-cover"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-start justify-between gap-1.5">
                            <p className="line-clamp-2 text-xs leading-snug font-semibold">
                              {book.titleZh}
                            </p>
                            <ChevronRight
                              className={cn(
                                "mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform",
                                expanded && "rotate-90",
                              )}
                            />
                          </div>
                          <p className="mt-0.5 truncate text-[10px] text-muted-foreground">
                            {book.authorZh || book.author || book.title}
                          </p>
                          <div className="mt-1 flex items-center gap-1.5">
                            {renderBookStatus(book)}
                          </div>
                          <div className="mt-0.5">
                            <BookProgressBreakdown book={book} compact />
                          </div>
                        </div>
                      </button>
                      {expanded ? (
                        <div className="border-t border-border/40 bg-card/70 px-2 py-1.5">
                          {book.status === "error" ? (
                            <div className="space-y-1.5 px-1 py-1">
                              <p className="text-[11px] text-destructive">
                                {book.message ?? "翻译失败"}
                              </p>
                              <button
                                type="button"
                                onClick={() => void startTranslation(book.id)}
                                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-border/80 bg-card px-2 text-[11px] font-medium text-foreground hover:bg-muted"
                              >
                                <Languages className="size-3" />
                                重试翻译
                              </button>
                            </div>
                          ) : book.chapters.length > 0 ? (
                            renderBookToc(book)
                          ) : (
                            <p className="px-2 py-2 text-[11px] text-muted-foreground">
                              {book.message ?? "正在准备目录…"}
                            </p>
                          )}
                        </div>
                      ) : null}
                    </div>
                  );
                })
              )
            ) : uploads.length === 0 ? (
              renderListPlaceholder(uploadsLoading, "还没有上传的书籍")
            ) : (
              uploads.map((upload) => {
                const book = bookById.get(upload.id);
                const expanded = expandedBookId === upload.id;
                const selected = selectedUploadId === upload.id;
                const isTranslatable = [".epub", ".pdf", ".mobi", ".azw3"].includes(
                  upload.extension.toLowerCase(),
                );
                const busy =
                  Boolean(translatingIds[upload.id]) ||
                  book?.status === "translating";
                return (
                  <div
                    key={upload.id}
                    className={cn(
                      "border-b border-border/50",
                      expanded && "bg-emerald-50/25",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => handleUploadSelect(upload)}
                      className={cn(
                        "flex w-full cursor-pointer items-start gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-muted/50",
                        selected && "bg-emerald-50/70",
                      )}
                    >
                      {book ? (
                        <img
                          src={`/api/books/${book.id}/cover`}
                          alt=""
                          loading="lazy"
                          className="h-[54px] w-9 shrink-0 rounded border border-border/70 bg-muted/40 object-cover"
                        />
                      ) : (
                        <span className="flex h-[54px] w-9 shrink-0 items-center justify-center rounded border border-border/70 bg-muted/40 text-muted-foreground">
                          {fileIcon(upload.name)}
                        </span>
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-start justify-between gap-1.5">
                          <p className="line-clamp-2 text-xs leading-snug font-semibold">
                            {book?.titleZh ?? upload.name}
                          </p>
                          <ChevronRight
                            className={cn(
                              "mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform",
                              expanded && "rotate-90",
                            )}
                          />
                        </div>
                        <p className="mt-0.5 truncate text-[10px] text-muted-foreground">
                          {upload.name}
                        </p>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          <span className="rounded-full border border-border/70 bg-card/70 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                            {upload.extension.replace(".", "").toUpperCase() ||
                              "FILE"}{" "}
                            · {formatBytes(upload.size)}
                          </span>
                          {book ? (
                            renderBookStatus(book)
                          ) : isTranslatable ? (
                            <span className="rounded-full border border-border/70 bg-card/70 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                              未翻译
                            </span>
                          ) : null}
                        </div>
                        {book ? (
                          <div className="mt-1">
                            <BookProgressBreakdown book={book} compact />
                          </div>
                        ) : null}
                      </div>
                    </button>
                    {expanded ? (
                      <div className="border-t border-border/40 bg-card/70 px-2 py-1.5">
                        {book?.status === "error" ? (
                          <div className="space-y-1.5 px-1 py-1">
                            <p className="text-[11px] text-destructive">
                              {book.message ?? "翻译失败"}
                            </p>
                            <button
                              type="button"
                              onClick={() => void startTranslation(upload.id)}
                              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-border/80 bg-card px-2 text-[11px] font-medium text-foreground hover:bg-muted"
                            >
                              <Languages className="size-3" />
                              重试翻译
                            </button>
                          </div>
                        ) : book && book.chapters.length > 0 ? (
                          renderBookToc(book)
                        ) : isTranslatable ? (
                          <div className="space-y-1.5 px-1 py-1">
                            <p className="text-[11px] text-muted-foreground">
                              {busy
                                ? (book?.message ?? "正在通知大模型翻译…")
                                : "尚未翻译为中文"}
                            </p>
                            {busy ? null : (
                              <button
                                type="button"
                                onClick={() => void startTranslation(upload.id)}
                                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-2 text-[11px] font-medium text-emerald-700 hover:bg-emerald-100"
                              >
                                <Languages className="size-3" />
                                翻译为中文
                              </button>
                            )}
                          </div>
                        ) : (
                          <p className="px-2 py-2 text-[11px] text-muted-foreground">
                            非 EPUB / PDF / MOBI / AZW3 文件，仅支持上传与 MCP 读取。
                          </p>
                        )}
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>
          )}
        </section>

        {/* Right column: reader / book detail (only in three-column reading mode) */}
        {readerOpen ? (
        <div
          ref={readerCardRef}
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col bg-card/30 lg:h-full",
            readerFullscreen &&
              "fixed inset-0 z-[100] h-dvh w-screen flex-none bg-background",
          )}
        >
          <div
            data-reader-toolbar
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/25 px-3 py-2"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <button
                type="button"
                onClick={closeReader}
                aria-label="收起阅读区"
                title="收起阅读区（返回两栏）"
                className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border/80 bg-card/60 text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => void goHistory(-1)}
                  disabled={historyIndex <= 0}
                  aria-label="后退"
                  title="后退（Alt + ←）"
                  className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md border border-border/80 bg-card/60 text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:border-border/80 disabled:hover:text-muted-foreground"
                >
                  <ArrowLeft className="size-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => void goHistory(1)}
                  disabled={historyIndex >= historyCount - 1}
                  aria-label="前进"
                  title="前进（Alt + →）"
                  className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md border border-border/80 bg-card/60 text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:border-border/80 disabled:hover:text-muted-foreground"
                >
                  <ArrowRight className="size-3.5" />
                </button>
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-semibold">
                  {activeFile
                    ? (activeFile.chapterTitle ?? activeFile.displayName)
                    : activePdf
                      ? (activeBook?.titleZh ?? activeBook?.title ?? "PDF 阅读器")
                      : detailBook
                        ? detailBook.titleZh
                        : detailUpload
                          ? detailUpload.name
                          : "阅读区"}
                </p>
                <p className="truncate font-mono text-[10px] text-muted-foreground">
                  {activeFile
                    ? activeFile.path
                    : activePdf
                      ? `/library/${activePdf.bookId}/pdf`
                      : detailBook
                        ? `/library/${detailBook.id}`
                        : detailUpload
                          ? detailUpload.id
                          : "选择中间栏的书籍开始阅读"}
                  {activeFile && activeChapterIndex >= 0
                    ? ` · 第 ${activeChapterIndex + 1}/${activeBook?.chapters.length ?? 0} 章`
                    : ""}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {activeFile ? (
                <>
                  {!activeFile.name.endsWith(".json") ? (
                    <div className="flex items-center gap-1 rounded-md border border-border/80 bg-card/60 px-2 py-1">
                      <Type className="size-3.5 shrink-0 text-muted-foreground" />
                      <select
                        value={readerFont}
                        onChange={(event) =>
                          setReaderFont(event.target.value as ReaderFontKey)
                        }
                        aria-label="阅读字体"
                        title="选择阅读字体"
                        className="h-6 cursor-pointer bg-transparent text-[11px] font-medium text-foreground outline-none"
                      >
                        {(Object.keys(READER_FONTS) as ReaderFontKey[]).map(
                          (key) => (
                            <option key={key} value={key}>
                              {READER_FONTS[key].label}
                            </option>
                          ),
                        )}
                      </select>
                      <span className="mx-0.5 h-4 w-px bg-border/80" />
                      <button
                        type="button"
                        onClick={() =>
                          setReaderFontSize((size) =>
                            Math.max(READER_FONT_SIZE_MIN, size - 1),
                          )
                        }
                        disabled={readerFontSize <= READER_FONT_SIZE_MIN}
                        aria-label="减小字号"
                        title="减小字号"
                        className="inline-flex size-6 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
                      >
                        <Minus className="size-3" />
                      </button>
                      <span className="w-7 text-center text-[11px] tabular-nums text-muted-foreground">
                        {readerFontSize}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setReaderFontSize((size) =>
                            Math.min(READER_FONT_SIZE_MAX, size + 1),
                          )
                        }
                        disabled={readerFontSize >= READER_FONT_SIZE_MAX}
                        aria-label="增大字号"
                        title="增大字号"
                        className="inline-flex size-6 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
                      >
                        <Plus className="size-3" />
                      </button>
                    </div>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => goToChapter(prevChapter)}
                    disabled={!prevChapter}
                    aria-label="上一章"
                    title="上一章（全屏时 ←）"
                    className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-border/80 bg-card/60 px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <ChevronLeft className="size-3.5" />
                    上一章
                  </button>
                  <button
                    type="button"
                    onClick={() => goToChapter(nextChapter)}
                    disabled={!nextChapter}
                    aria-label="下一章"
                    title="下一章（全屏时 →）"
                    className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-border/80 bg-card/60 px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    下一章
                    <ChevronRight className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void copyVfsPath(activeFile.path)}
                    className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-border/80 bg-card/60 px-2.5 text-[11px] font-medium text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground"
                  >
                    <Copy className="size-3" />
                    复制路径
                  </button>
                  <a
                    href={`/api/vfs/file?path=${encodeURIComponent(activeFile.path)}&raw=1`}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border/80 bg-card/60 px-2.5 text-[11px] font-medium text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground"
                  >
                    <ExternalLink className="size-3" />
                    原文
                  </a>
                  {activeFile.chapterId && activeFile.path.startsWith(`/library/${activeFile.bookId}/chapters/`) ? (
                    <Button type="button" size="sm" variant="outline" onClick={() => setChapterEdit({
                      bookId: activeFile.bookId, chapterId: activeFile.chapterId!, path: activeFile.path,
                    })}>编辑章节</Button>
                  ) : null}
                </>
              ) : null}
              {activeBook ? <EpubDownload book={activeBook} compact /> : null}
              {activeBook ? (
                <button
                  type="button"
                  onClick={() => openGlossary(activeBook.id)}
                  aria-label="打开术语表"
                  title="查看 / 编辑本书术语表"
                  className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-border/80 bg-card/60 px-2.5 text-[11px] font-medium text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground"
                >
                  <BookMarked className="size-3 text-emerald-600" />
                  术语表
                  {glossaryCounts[activeBook.id] != null ? (
                    <span className="rounded-full bg-emerald-50 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700">
                      {glossaryCounts[activeBook.id]}
                    </span>
                  ) : null}
                </button>
              ) : null}
              {activeFile || activePdf || readerFullscreen ? (
                <button
                  type="button"
                  onClick={toggleReaderFullscreen}
                  aria-label={readerFullscreen ? "退出全屏" : "全屏阅读"}
                  title={
                    readerFullscreen ? "退出全屏（Esc）" : "全屏阅读（F）"
                  }
                  className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-emerald-200 bg-emerald-50/80 px-2.5 text-[11px] font-medium text-emerald-700 transition-colors hover:border-emerald-300 hover:bg-emerald-100/80"
                >
                  {readerFullscreen ? (
                    <Minimize2 className="size-3" />
                  ) : (
                    <Maximize2 className="size-3" />
                  )}
                  {readerFullscreen ? "退出全屏" : "全屏"}
                </button>
              ) : null}
            </div>
          </div>
          {readerFullscreen ? (
            <div className="flex shrink-0 flex-wrap items-center justify-center gap-x-2 gap-y-0.5 border-b border-border/50 bg-muted/20 px-2 py-1 text-center text-[11px] text-muted-foreground">
              <span>
                {activeBook?.titleZh ?? activeBook?.title ?? "虚拟目录"}
              </span>
              <span>·</span>
              <span>
                全屏阅读中 · Esc 退出 · ← →{" "}
                {activePdf ? "翻页" : "切换章节"} · Alt + ← → 后退/前进
              </span>
            </div>
          ) : null}
          {activePdf ? (
            <PdfReader
              key={`${activePdf.bookId}-${activePdf.variant}-${historyIndex}`}
              ref={pdfReaderRef}
              bookId={activePdf.bookId}
              title={activeBook?.titleZh ?? activeBook?.title}
              hasTranslated={Boolean(activeBook?.translatedPdfFile)}
              translatedUpdatedAt={activeBook?.translatedPdfUpdatedAt}
              pdfBuildError={activeBook?.pdfBuildError}
              initialVariant={activePdf.variant}
              initialPage={
                readingProgress[activePdf.bookId]?.kind === "pdf" &&
                readingProgress[activePdf.bookId]?.variant === activePdf.variant
                  ? readingProgress[activePdf.bookId]?.page
                  : undefined
              }
              fullscreen={readerFullscreen}
              onVariantChange={(nextVariant) =>
                void visitReaderTarget({
                  kind: "pdf",
                  path: `/library/${activePdf.bookId}/pdf`,
                  variant: nextVariant,
                })
              }
              onProgress={handlePdfProgress}
            />
          ) : fileLoading ? (
            <div className="flex min-h-[320px] flex-1 flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-5 animate-spin" />
              正在打开文件…
            </div>
          ) : activeFile ? (
            <div
              ref={readerScrollRef}
              onScroll={handleReaderScroll}
              className="reader-scroll min-h-0 flex-1 overflow-x-hidden px-4 py-3 sm:px-5"
            >
              {activeFile.name.endsWith(".json") ? (
                <CodeBlock
                  code={activeFile.content}
                  language="json"
                  className="border-border/70 bg-muted/30"
                />
              ) : (
                <article
                  className={cn(
                    "reader-content mx-auto pb-6",
                    readerFullscreen
                      ? "max-w-3xl px-4 py-2"
                      : "max-w-3xl",
                  )}
                  style={
                    {
                      "--reader-font-family": READER_FONTS[readerFont].stack,
                      "--reader-font-size": `${readerFontSize}px`,
                    } as CSSProperties
                  }
                >
                  <MarkdownView
                    content={activeFile.content}
                    bookId={activeFile.bookId}
                    searchHit={chapterSearchHit}
                    onNavigate={navigateFromMarkdown}
                    linkOptions={{
                      baseDir: activeFile.path.split("/").slice(0, -1).join("/"),
                      progressTargetPath: activeTocProgressTarget,
                      progressLinkRef: (el) => {
                        progressLinkRef.current = el;
                      },
                    }}
                  />
                </article>
              )}
            </div>
          ) : detailBook || detailUpload ? (
            <div className="vfs-scroll min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
              <div className="mx-auto flex max-w-xl flex-col gap-4">
                <div className="flex gap-4">
                  {detailBook ? (
                    <img
                      src={`/api/books/${detailBook.id}/cover`}
                      alt={`${detailBook.titleZh} 封面`}
                      className="aspect-[2/3] w-28 shrink-0 rounded-lg border border-border/70 object-cover shadow-sm"
                    />
                  ) : (
                    <div className="flex aspect-[2/3] w-28 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/40 text-muted-foreground">
                      {detailUpload ? (
                        fileIcon(detailUpload.name)
                      ) : (
                        <BookOpen className="size-6" />
                      )}
                    </div>
                  )}
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <p className="text-base leading-snug font-semibold">
                      {detailBook?.titleZh ?? detailUpload?.name ?? "书籍"}
                    </p>
                    {detailBook ? (
                      <p className="text-xs text-muted-foreground">
                        {detailBook.title}
                        {detailBook.authorZh || detailBook.author
                          ? ` · ${detailBook.authorZh || detailBook.author}`
                          : ""}
                      </p>
                    ) : null}
                    {detailUpload ? (
                      <p className="font-mono text-[10px] break-all text-muted-foreground">
                        {detailUpload.id} · {formatBytes(detailUpload.size)} ·{" "}
                        {formatTime(detailUpload.uploadedAt)}
                      </p>
                    ) : null}
                    {detailBook ? (
                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        {renderBookStatus(detailBook)}
                        {detailBook.status === "translating" ? (
                          <span className="text-[11px] text-muted-foreground">
                            进度见右下角浮动层
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                    {detailBook ? (
                      <div className="pt-1">
                        <BookProgressBreakdown book={detailBook} />
                      </div>
                    ) : null}
                    {detailBook ? renderBookReadingProgress(detailBook.id) : null}
                  </div>
                </div>
                {detailBook?.status === "error" ? (
                  <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                    {detailBook.message ?? "翻译失败"}
                  </p>
                ) : null}
                <div className="flex flex-wrap items-center gap-2">
                  {detailBook?.status === "done" ? (
                    <>
                      <HaloButton
                        type="button"
                        onClick={() => void openBook(detailBook.id)}
                      >
                        <BookOpen className="size-4" />
                        {readingProgress[detailBook.id]
                          ? "继续阅读"
                          : "开始阅读"}
                      </HaloButton>
                      <button
                        type="button"
                        onClick={() => void loadBookToc(detailBook.id)}
                        className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-card/70 px-3.5 text-xs font-medium text-foreground transition-colors hover:border-ring/60 hover:bg-muted"
                      >
                        <FolderOpen className="size-3.5" />
                        打开目录
                      </button>
                    </>
                  ) : detailBook?.status === "error" ? (
                    <HaloButton
                      type="button"
                      onClick={() => void startTranslation(detailBook.id)}
                    >
                      <Languages className="size-4" />
                      重试翻译
                    </HaloButton>
                  ) : detailUpload &&
                    [".epub", ".pdf", ".mobi", ".azw3"].includes(
                      detailUpload.extension.toLowerCase(),
                    ) ? (
                    detailBook?.status === "translating" ||
                    translatingIds[detailUpload.id] ? (
                      <HaloButton
                        type="button"
                        isLoading
                        loadingText="翻译中…"
                      >
                        <Languages className="size-4" />
                        翻译中
                      </HaloButton>
                    ) : (
                      <HaloButton
                        type="button"
                        onClick={() => void startTranslation(detailUpload.id)}
                      >
                        <Languages className="size-4" />
                        翻译为中文
                      </HaloButton>
                    )
                  ) : null}
                  {detailBook ? <EpubDownload book={detailBook} /> : null}
                  {detailBook ? (
                    <button
                      type="button"
                      onClick={() => openGlossary(detailBook.id)}
                      aria-label="打开术语表"
                      title="查看 / 编辑本书术语表"
                      className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-card/70 px-3.5 text-xs font-medium text-foreground transition-colors hover:border-ring/60 hover:bg-muted"
                    >
                      <BookMarked className="size-3.5 text-emerald-600" />
                      术语表
                      {glossaryCounts[detailBook.id] != null ? (
                        <span className="rounded-full bg-emerald-50 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700">
                          {glossaryCounts[detailBook.id]}
                        </span>
                      ) : null}
                    </button>
                  ) : null}
                  {detailUpload ? (
                    <>
                      <a
                        href={`/api/uploads/${encodeURIComponent(detailUpload.storedName)}?download=1`}
                        download={detailUpload.name}
                        className="inline-flex h-9 items-center gap-1.5 rounded-full border border-border/80 bg-card/70 px-3.5 text-xs font-medium text-foreground transition-colors hover:border-ring/60 hover:bg-muted"
                      >
                        <Download className="size-3.5" />
                        下载原文件
                      </a>
                      <button
                        type="button"
                        onClick={() => void removeUpload(detailUpload.id)}
                        aria-label={`删除 ${detailUpload.name}`}
                        title="删除上传文件"
                        className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-card/70 px-3.5 text-xs font-medium text-muted-foreground transition-colors hover:border-destructive/50 hover:text-destructive"
                      >
                        <Trash2 className="size-3.5" />
                        删除上传
                      </button>
                    </>
                  ) : null}
                </div>
                {detailBook && detailBook.chapters.length > 0 ? (
                  <div className="rounded-lg border border-border/70 bg-card/50">
                    <div className="border-b border-border/60 px-3 py-2 text-[11px] font-semibold text-muted-foreground">
                      目录
                    </div>
                    <div className="p-1.5">{renderBookToc(detailBook)}</div>
                  </div>
                ) : null}
              </div>
            </div>
          ) : (
            <div className="flex min-h-[320px] flex-1 items-center justify-center p-6">
              <EmptyState
                icon={<BookOpen className="size-5" />}
                title="选择一本书开始阅读"
                description="在中间栏点击书籍卡片上的「阅读」按钮，即可进入三栏阅读模式。"
              />
            </div>
          )}
        </div>
        ) : null}
      </div>

      {/* Floating translation progress layer / minimized bottom bar */}
      {translationJobs.length > 0 && !progressMinimized ? (
        <aside
          aria-label="翻译进度"
          className="fixed right-4 bottom-4 z-[120] flex max-h-[min(48vh,380px)] w-[min(360px,calc(100vw-2rem))] flex-col overflow-hidden rounded-2xl border border-emerald-200/80 bg-card/95 shadow-xl backdrop-blur-xl"
        >
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-emerald-50/60 px-3 py-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="relative flex size-2 shrink-0">
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-400 opacity-60" />
                <span className="relative inline-flex size-2 rounded-full bg-emerald-500" />
              </span>
              <p className="text-xs font-semibold">翻译进度</p>
              <span className="rounded-full border border-emerald-200 bg-card/70 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700">
                {translationJobs.length} 本进行中
              </span>
            </div>
            <button
              type="button"
              onClick={() => setProgressMinimized(true)}
              aria-label="缩小到底部栏"
              title="缩小到底部栏"
              className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border/80 bg-card/70 text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground"
            >
              <ChevronDown className="size-3.5" />
            </button>
          </div>
          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2.5">
            {translationJobs.map((job) => (
              <div
                key={job.id}
                className="rounded-xl border border-border/70 bg-card/70 p-2.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <p className="line-clamp-1 text-xs font-medium">
                    {job.title}
                  </p>
                  <span className="shrink-0 font-mono text-[11px] font-semibold text-emerald-700">
                    {job.progress}%
                  </span>
                </div>
                <HaloProgress
                  value={job.progress}
                  showValue={false}
                  className="mt-2"
                />
                <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                  <span className="truncate">
                    {job.message ?? "正在翻译…"}
                  </span>
                  <span className="shrink-0 font-mono tabular-nums">
                    {job.textLabel}
                  </span>
                </div>
                {job.imageLabel ? (
                  <div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                    <span className="truncate">插图翻译</span>
                    <span className="shrink-0 font-mono tabular-nums text-sky-700">
                      {job.imageLabel}
                      {job.imagePercent != null
                        ? ` · ${job.imagePercent}%`
                        : ""}
                    </span>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/50 px-3 py-1.5 text-[10px] text-muted-foreground">
            <span>可随时缩小到底部栏继续显示进度</span>
            <button
              type="button"
              onClick={() => setProgressMinimized(true)}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 text-[11px] font-medium text-emerald-700 transition-colors hover:text-emerald-900"
            >
              <ChevronDown className="size-3" />
              缩小
            </button>
          </div>
        </aside>
      ) : null}

      {showMinimizedProgressBar ? (
        <div
          aria-label="翻译进度（已缩小）"
          className="fixed inset-x-0 bottom-0 z-[120] flex h-11 items-center gap-2 border-t border-emerald-200/80 bg-card/95 px-2 shadow-[0_-6px_20px_rgba(47,79,69,0.08)] backdrop-blur-xl sm:gap-3 sm:px-4"
        >
          <div className="flex shrink-0 items-center gap-2 text-xs font-semibold">
            <span className="relative flex size-2">
              <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-400 opacity-60" />
              <span className="relative inline-flex size-2 rounded-full bg-emerald-500" />
            </span>
            <span className="hidden sm:inline">翻译中</span>
            <span className="font-mono text-emerald-700">
              {translationJobs.length} 本
            </span>
          </div>
          <div className="flex min-w-0 flex-1 items-center gap-3 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {translationJobs.map((job) => (
              <div
                key={job.id}
                className="flex min-w-0 shrink-0 items-center gap-2"
              >
                <span className="max-w-[120px] truncate text-[11px] font-medium sm:max-w-[200px]">
                  {job.title}
                </span>
                <div className="hidden w-32 shrink-0 sm:block">
                  <HaloProgress value={job.progress} showValue={false} />
                </div>
                <span className="font-mono text-[11px] font-semibold text-emerald-700">
                  {job.progress}%
                </span>
                <span className="hidden font-mono text-[10px] text-muted-foreground md:inline">
                  {job.textLabel}
                </span>
                {job.imageLabel ? (
                  <span className="hidden font-mono text-[10px] text-sky-700 lg:inline">
                    {job.imageLabel}
                  </span>
                ) : null}
              </div>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setProgressMinimized(false)}
            aria-label="展开翻译进度"
            title="展开翻译进度"
            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-2 text-[11px] font-medium text-emerald-700 transition-colors hover:bg-emerald-100"
          >
            <ChevronUp className="size-3.5" />
            展开
          </button>
        </div>
      ) : null}

      {/* Upload dialog */}
      {uploadDialogOpen ? (
        <div
          className="fixed inset-0 z-[140] flex items-center justify-center bg-foreground/20 p-3 backdrop-blur-sm sm:p-4"
          onClick={() => {
            if (!uploading) setUploadDialogOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="上传文件"
            data-upload-dialog
            className="flex max-h-[calc(100dvh-1.5rem)] w-full max-w-xl flex-col overflow-y-auto overscroll-contain rounded-2xl border border-border bg-card p-4 shadow-2xl sm:max-h-[calc(100dvh-2rem)]"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="flex items-center gap-2 text-sm font-semibold">
                  <Upload className="size-4 text-emerald-600" />
                  上传文件
                </p>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                  文件保存在本机 uploads 目录，可通过 MCP 接口让大模型读取；上传 EPUB / PDF / MOBI / AZW3 会自动开始中文翻译。
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (!uploading) setUploadDialogOpen(false);
                }}
                aria-disabled={uploading || undefined}
                aria-label="关闭上传窗口"
                className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border/80 bg-card/70 text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:bg-muted/40"
              >
                <X className="size-4" />
              </button>
            </div>
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                setDragActive(false);
              }}
              onDrop={(e) => {
                e.preventDefault();
                setDragActive(false);
                const file = e.dataTransfer.files?.[0];
                if (file && !uploading) void uploadFile(file);
              }}
              className={cn(
                "mt-4 flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed px-4 py-6 text-center transition-colors sm:px-6 sm:py-9",
                dragActive
                  ? "border-primary bg-primary/5"
                  : "border-border/80 bg-muted/25",
              )}
            >
              <input
                ref={uploadInputRef}
                type="file"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file && !uploading) void uploadFile(file);
                  e.currentTarget.value = "";
                }}
              />
              <div className="flex size-12 items-center justify-center rounded-2xl border border-emerald-200 bg-emerald-50 text-emerald-600">
                {uploading ? (
                  <Loader2 className="size-5 animate-spin" />
                ) : (
                  <Upload className="size-5" />
                )}
              </div>
              <div className="space-y-1">
                <p className="text-sm font-medium">
                  {uploading
                    ? uploadStage === "processing"
                      ? (uploadProcessLabel ?? "正在解析文件…")
                      : `正在上传… ${uploadProgress ?? 0}%`
                    : "拖拽文件到这里，或点击选择文件"}
                </p>
                <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
                  支持文本、Markdown、JSON、CSV、EPUB、PDF、MOBI、AZW3、DOCX、图片等格式，单文件上限 1 GB
                </p>
              </div>
              <HaloButton
                type="button"
                isLoading={uploading}
                loadingText={
                  uploadStage === "processing" ? "解析中…" : "上传中…"
                }
                staggerLabel={false}
                onClick={() => uploadInputRef.current?.click()}
              >
                <Upload className="size-4" />
                选择文件
              </HaloButton>
            </div>
            {uploading ? (
              <div className="mt-3 rounded-xl border border-border/80 bg-muted/25 px-3 py-2.5">
                <div className="flex items-center justify-between gap-3 text-xs">
                  <span className="min-w-0 truncate font-medium">
                    {uploadingName ?? "正在上传…"}
                  </span>
                  <span className="shrink-0 tabular-nums text-muted-foreground">
                    {uploadStage === "processing"
                      ? uploadProcessProgress != null
                        ? `${uploadProcessProgress}%`
                        : "解析中…"
                      : `${uploadProgress ?? 0}%`}
                  </span>
                </div>
                <HaloProgress
                  className="mt-2"
                  value={
                    uploadStage === "processing"
                      ? uploadProcessProgress
                      : (uploadProgress ?? 0)
                  }
                />
                {uploadStage === "processing" ? (
                  <p
                    className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground"
                    data-upload-stage-label
                  >
                    {uploadProcessLabel ??
                      "文件已上传，正在后台解析（解压、提取章节、封面、图片）…"}
                    {uploadingSize > 0 ? (
                      <span className="ml-1 font-mono tabular-nums">
                        · 已上传 {formatBytes(uploadingSize)}
                      </span>
                    ) : null}
                  </p>
                ) : (
                  <div
                    className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] leading-relaxed text-muted-foreground"
                    data-upload-metrics
                  >
                    <span className="font-mono tabular-nums" data-upload-bytes>
                      已上传 {formatBytes(uploadLoadedBytes)} /{" "}
                      {formatBytes(uploadTotalBytes)}
                    </span>
                    <span aria-hidden="true">·</span>
                    {uploadSpeedText ? (
                      <span
                        className="font-mono tabular-nums text-emerald-700"
                        data-upload-speed
                      >
                        {uploadSpeedText}
                      </span>
                    ) : (
                      <span data-upload-speed>正在计算速度…</span>
                    )}
                    {uploadEtaText ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums" data-upload-eta>
                          剩余时间：{uploadEtaText}
                        </span>
                      </>
                    ) : null}
                  </div>
                )}
              </div>
            ) : null}
            {uploadError ? (
              <div className="mt-3 flex items-start gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-xs text-destructive">
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                <span className="break-all">{uploadError}</span>
              </div>
            ) : null}
            <div className="mt-3 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
              <HaloBadge variant="outline">POST /api/upload</HaloBadge>
              <HaloBadge variant="outline">GET /api/uploads</HaloBadge>
              <HaloBadge variant="outline">DELETE /api/uploads/[id]</HaloBadge>
            </div>
          </div>
        </div>
      ) : null}

      {/* MCP dialog */}
      {mcpDialogOpen ? (
        <div
          className="fixed inset-0 z-[140] flex items-center justify-center bg-foreground/20 p-3 backdrop-blur-sm sm:p-4"
          onClick={() => setMcpDialogOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="MCP 接口"
            className="w-full max-w-lg overflow-y-auto overscroll-contain rounded-2xl border border-border bg-card p-4 shadow-2xl max-h-[calc(100dvh-1.5rem)] sm:max-h-[calc(100dvh-2rem)]"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="flex items-center gap-2 text-sm font-semibold">
                  <Sparkles className="size-4 text-emerald-600" />
                  MCP 接口
                </p>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                  将以下地址添加到支持 Streamable HTTP 的 MCP 客户端，由大模型主动调用上传与查询工具。
                </p>
              </div>
              <button
                type="button"
                onClick={() => setMcpDialogOpen(false)}
                aria-label="关闭 MCP 窗口"
                className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border/80 bg-card/70 text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            </div>
            <div className="mt-4 flex items-center gap-2 rounded-xl border border-border/70 bg-muted/40 px-3 py-2">
              <code className="min-w-0 flex-1 truncate text-xs text-foreground">
                {mcpEndpoint}
              </code>
              <HaloButton
                type="button"
                onClick={() => void copyMcpEndpoint()}
                className="shrink-0"
              >
                {copiedMcp ? (
                  <Check className="size-4" />
                ) : (
                  <Copy className="size-4" />
                )}
                {copiedMcp ? "已复制" : "复制"}
              </HaloButton>
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              {[
                "upload_file",
                "list_uploads",
                "get_upload",
                "delete_upload",
                "list_virtual_files",
                "read_virtual_file",
                "get_translation_job",
                "list_book_images",
                "get_book_image",
                "save_book_image",
                "save_translation_chapter",
                "save_pdf_page_translation",
                "update_translation_titles",
              ].map((tool) => (
                <HaloBadge key={tool} variant="outline">
                  {tool}
                </HaloBadge>
              ))}
            </div>
            <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
              大模型可调用 <code className="text-foreground">upload_file</code>{" "}
              上传文本或 Base64 文件，再用{" "}
              <code className="text-foreground">get_upload</code>{" "}
              读取文本 / 图片内容；插图通过{" "}
              <code className="text-foreground">get_book_image</code>{" "}
              直接交给多模态模型翻译并重建，再用{" "}
              <code className="text-foreground">save_book_image</code>{" "}
              写回；也支持通过普通 HTTP 接口{" "}
              <code className="text-foreground">POST /api/upload</code>{" "}
              上传（multipart 字段 <code className="text-foreground">file</code>）。
            </p>
          </div>
        </div>
      ) : null}

      {/* Shortcuts / help popover */}
      {helpOpen ? (
        <div
          className="fixed inset-0 z-[140] flex items-center justify-center bg-foreground/20 p-3 backdrop-blur-sm sm:p-4"
          onClick={() => setHelpOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="快捷键与帮助"
            data-help-dialog
            className="flex max-h-[calc(100dvh-1.5rem)] w-full max-w-md flex-col overflow-y-auto overscroll-contain rounded-2xl border border-border bg-card p-4 shadow-2xl sm:max-h-[calc(100dvh-2rem)]"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="flex items-center gap-2 text-sm font-semibold">
                  <Keyboard className="size-4 text-emerald-600" />
                  快捷键与帮助
                </p>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                  阅读、目录搜索与界面操作的快捷方式。
                </p>
              </div>
              <button
                type="button"
                onClick={() => setHelpOpen(false)}
                aria-label="关闭快捷键帮助"
                className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border/80 bg-card/70 text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            </div>
            <dl className="mt-4 space-y-2 text-xs">
              {[
                {
                  keys: ["Alt", "← / →"],
                  label: "阅读历史后退 / 前进",
                },
                {
                  keys: ["F"],
                  label: "进入 / 退出全屏阅读",
                },
                {
                  keys: ["← / →"],
                  label: "全屏阅读时切换上一章 / 下一章（PDF 翻页）",
                },
                {
                  keys: ["Esc"],
                  label: "退出全屏、关闭弹窗 / 抽屉，或清空目录搜索",
                },
                {
                  keys: ["?"],
                  label: "打开 / 关闭本快捷键面板",
                },
              ].map((item) => (
                <div
                  key={item.label}
                  className="flex items-start justify-between gap-3 rounded-xl border border-border/70 bg-muted/25 px-3 py-2"
                >
                  <dt className="flex shrink-0 flex-wrap items-center gap-1">
                    {item.keys.map((key) => (
                      <kbd
                        key={key}
                        className="rounded-md border border-border bg-card px-1.5 py-0.5 font-mono text-[10px] font-medium text-foreground shadow-sm"
                      >
                        {key}
                      </kbd>
                    ))}
                  </dt>
                  <dd className="min-w-0 text-right text-[11px] leading-relaxed text-muted-foreground">
                    {item.label}
                  </dd>
                </div>
              ))}
            </dl>
            <div className="mt-3 rounded-xl border border-emerald-200/70 bg-emerald-50/60 px-3 py-2 text-[11px] leading-relaxed text-emerald-900">
              目录支持中文 / English 关键词搜索（不区分大小写），输入即过滤，按 Esc 清空；移动端可通过顶部「目录」按钮打开章节抽屉。
            </div>
            <div className="mt-4 flex justify-end">
              <HaloButton type="button" onClick={() => setHelpOpen(false)}>
                知道了
              </HaloButton>
            </div>
          </div>
        </div>
      ) : null}

      {chapterEdit ? (
        <ChapterEditor
          bookId={chapterEdit.bookId}
          chapterId={chapterEdit.chapterId}
          onClose={() => setChapterEdit(null)}
          onSaved={() => {
            setChapterEdit(null);
            void openVfsFile(chapterEdit.path);
            void refreshBooks(true);
          }}
        />
      ) : null}
      {/* Glossary dialog */}
      {glossaryBookId ? (
        <GlossaryDialog
          key={glossaryBookId}
          bookId={glossaryBookId}
          bookTitle={
            bookById.get(glossaryBookId)?.titleZh ||
            bookById.get(glossaryBookId)?.title ||
            glossaryBookId
          }
          onClose={closeGlossary}
          onCountChange={handleGlossaryCountChange}
        />
      ) : null}
    </div>
  );
}
