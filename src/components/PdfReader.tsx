"use client";

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import {
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  FileText,
  Languages,
  Loader2,
  Minus,
  Plus,
  RefreshCw,
} from "lucide-react";
import { cn } from "@/lib/utils";

export type PdfVariant = "original" | "translated";

export interface PdfReaderHandle {
  prevPage: () => void;
  nextPage: () => void;
  goToPage: (page: number) => void;
  getPage: () => number;
  getPageCount: () => number;
}

interface PdfReaderProps {
  bookId: string;
  title?: string;
  hasTranslated: boolean;
  translatedUpdatedAt?: string;
  pdfBuildError?: string;
  initialVariant?: PdfVariant;
  initialPage?: number;
  fullscreen?: boolean;
  onVariantChange?: (variant: PdfVariant) => void;
  onProgress?: (progress: {
    page: number;
    pageCount: number;
    variant: PdfVariant;
  }) => void;
}

const MIN_SCALE = 0.3;
const MAX_SCALE = 4;
const ZOOM_STEP = 0.15;

function friendlyPdfError(error: unknown, variant: PdfVariant, buildError?: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (raw.includes("409")) {
    return buildError
      ? `译文 PDF 尚未生成：${buildError}`
      : "译文 PDF 尚未生成，请先保存至少一章译文，或切换到原文阅读。";
  }
  if (raw.includes("404")) return "PDF 文件不存在或已被删除。";
  if (raw.includes("Invalid PDF") || raw.includes("InvalidPDF")) {
    return "PDF 文件无法解析，可能已损坏。";
  }
  if (raw.includes("Password") || raw.includes("password")) {
    return "PDF 已加密，需要密码才能打开。";
  }
  return `加载 PDF 失败：${raw || "未知错误"}`;
}

const PdfReader = forwardRef<PdfReaderHandle, PdfReaderProps>(function PdfReader(
  {
    bookId,
    title,
    hasTranslated,
    translatedUpdatedAt,
    pdfBuildError,
    initialVariant,
    initialPage,
    fullscreen = false,
    onVariantChange,
    onProgress,
  },
  ref,
) {
  const [variant, setVariant] = useState<PdfVariant>(() =>
    initialVariant === "original" ? "original" : hasTranslated ? "translated" : "original",
  );
  const [pdfDoc, setPdfDoc] = useState<any>(null);
  const [numPages, setNumPages] = useState(0);
  const [page, setPage] = useState(1);
  const [pageInput, setPageInput] = useState("1");
  const [loading, setLoading] = useState(true);
  const [rendering, setRendering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [fitWidth, setFitWidth] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [effectiveScale, setEffectiveScale] = useState(1);
  const [containerWidth, setContainerWidth] = useState(0);

  const scrollRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const renderTaskRef = useRef<any>(null);
  const initialPageRef = useRef(initialPage);
  initialPageRef.current = initialPage;

  useEffect(() => {
    if (!hasTranslated && variant === "translated") setVariant("original");
  }, [hasTranslated, variant]);

  useEffect(() => {
    if (initialVariant && (initialVariant === "original" || hasTranslated)) {
      setVariant(initialVariant);
    }
    // Only respond to explicit navigation target changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId, initialVariant]);

  // Observe available width so fit-width follows layout / fullscreen changes.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => setContainerWidth(el.clientWidth);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Load the selected PDF variant.
  useEffect(() => {
    let cancelled = false;
    let task: any = null;
    setLoading(true);
    setError(null);
    setPdfDoc(null);
    setNumPages(0);
    setPage(1);
    setPageInput("1");

    (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = "/pdfjs/pdf.worker.min.mjs";
        const url = `/api/books/${bookId}/pdf?variant=${variant}`;
        task = pdfjs.getDocument({
          url,
          cMapUrl: "/pdfjs/cmaps/",
          cMapPacked: true,
          standardFontDataUrl: "/pdfjs/standard_fonts/",
        });
        const doc = await task.promise;
        if (cancelled) {
          void doc.destroy?.();
          return;
        }
        const requestedPage = Number(initialPageRef.current);
        const startPage =
          Number.isFinite(requestedPage) && requestedPage >= 1
            ? Math.min(doc.numPages, Math.max(1, Math.round(requestedPage)))
            : 1;
        setPage(startPage);
        setPageInput(String(startPage));
        setPdfDoc(doc);
        setNumPages(doc.numPages);
        setLoading(false);
      } catch (loadError) {
        if (cancelled) return;
        setLoading(false);
        setError(friendlyPdfError(loadError, variant, pdfBuildError));
      }
    })();

    return () => {
      cancelled = true;
      try {
        renderTaskRef.current?.cancel?.();
      } catch {
        // ignore
      }
      if (task) {
        void task.destroy?.().catch(() => undefined);
      }
    };
    // translatedUpdatedAt reloads the translated document after a rebuild.
  }, [bookId, variant, translatedUpdatedAt, reloadKey, pdfBuildError]);

  const renderPage = useCallback(async () => {
    if (!pdfDoc || !canvasRef.current) return;
    const safePage = Math.min(Math.max(1, page), pdfDoc.numPages || 1);
    try {
      renderTaskRef.current?.cancel?.();
    } catch {
      // ignore
    }
    setRendering(true);
    try {
      const pdfPage = await pdfDoc.getPage(safePage);
      const base = pdfPage.getViewport({ scale: 1 });
      const available = Math.max(200, (containerWidth || 780) - 28);
      const fitScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, available / base.width));
      const scale = fitWidth ? fitScale : Math.min(MAX_SCALE, Math.max(MIN_SCALE, zoom));
      setEffectiveScale(scale);
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const cssViewport = pdfPage.getViewport({ scale });
      const pixelViewport = pdfPage.getViewport({ scale: scale * dpr });
      const canvas = canvasRef.current;
      if (!canvas) return;
      canvas.width = Math.max(1, Math.floor(pixelViewport.width));
      canvas.height = Math.max(1, Math.floor(pixelViewport.height));
      canvas.style.width = `${Math.floor(cssViewport.width)}px`;
      canvas.style.height = `${Math.floor(cssViewport.height)}px`;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Canvas 2D 不可用");
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      const task = pdfPage.render({
        canvas,
        canvasContext: context,
        viewport: pixelViewport,
      });
      renderTaskRef.current = task;
      await task.promise;
      setRendering(false);
    } catch (renderError: any) {
      if (renderError?.name === "RenderingCancelledException" || renderError?.name === "AbortException") {
        return;
      }
      console.warn("[pdf-reader] render failed", renderError);
      setRendering(false);
    }
  }, [pdfDoc, page, containerWidth, fitWidth, zoom]);

  useEffect(() => {
    void renderPage();
    return () => {
      try {
        renderTaskRef.current?.cancel?.();
      } catch {
        // ignore
      }
    };
  }, [renderPage]);

  useEffect(() => {
    setPageInput(String(page));
  }, [page]);

  useEffect(() => {
    if (!pdfDoc || !numPages) return;
    onProgress?.({ page, pageCount: numPages, variant });
  }, [pdfDoc, numPages, page, variant, onProgress]);

  const goToPage = useCallback(
    (target: number) => {
      if (!numPages) return;
      const next = Math.min(numPages, Math.max(1, Math.round(target)));
      setPage(next);
      scrollRef.current?.scrollTo({ top: 0, left: 0 });
    },
    [numPages],
  );

  const prevPage = useCallback(() => {
    setPage((current) => Math.max(1, current - 1));
    scrollRef.current?.scrollTo({ top: 0, left: 0 });
  }, []);

  const nextPage = useCallback(() => {
    setPage((current) => (numPages ? Math.min(numPages, current + 1) : current));
    scrollRef.current?.scrollTo({ top: 0, left: 0 });
  }, [numPages]);

  useImperativeHandle(
    ref,
    () => ({
      prevPage,
      nextPage,
      goToPage,
      getPage: () => page,
      getPageCount: () => numPages,
    }),
    [prevPage, nextPage, goToPage, page, numPages],
  );

  const zoomBy = (delta: number) => {
    const base = fitWidth ? effectiveScale : zoom;
    const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, base + delta));
    setFitWidth(false);
    setZoom(next);
    setEffectiveScale(next);
  };

  const switchVariant = (next: PdfVariant) => {
    if (next === variant) return;
    if (next === "translated" && !hasTranslated) return;
    if (onVariantChange) {
      onVariantChange(next);
      return;
    }
    setVariant(next);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/50 bg-card/50 px-3 py-2">
        <div className="flex items-center gap-1 rounded-md border border-emerald-200/80 bg-emerald-50/70 p-0.5">
          <button
            type="button"
            onClick={() => switchVariant("translated")}
            disabled={!hasTranslated}
            aria-label="显示译文 PDF"
            title={
              hasTranslated
                ? "显示版式译文 PDF"
                : pdfBuildError
                  ? `译文 PDF 暂不可用：${pdfBuildError}`
                  : "译文 PDF 尚未生成"
            }
            className={cn(
              "inline-flex h-6 cursor-pointer items-center gap-1 rounded px-2 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40",
              variant === "translated"
                ? "bg-card text-emerald-800 shadow-sm"
                : "text-emerald-700/80 hover:bg-emerald-100/70",
            )}
          >
            <Languages className="size-3" />
            译文
          </button>
          <button
            type="button"
            onClick={() => switchVariant("original")}
            aria-label="显示原文 PDF"
            title="显示原始 PDF"
            className={cn(
              "inline-flex h-6 cursor-pointer items-center gap-1 rounded px-2 text-[11px] font-medium transition-colors",
              variant === "original"
                ? "bg-card text-sky-800 shadow-sm"
                : "text-sky-700/80 hover:bg-sky-100/70",
            )}
          >
            <FileText className="size-3" />
            原文
          </button>
        </div>

        <div className="flex items-center gap-1 rounded-md border border-border/80 bg-card/70 px-1 py-0.5">
          <button
            type="button"
            onClick={prevPage}
            disabled={page <= 1 || loading || !numPages}
            aria-label="上一页"
            title="上一页"
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
          >
            <ChevronLeft className="size-3.5" />
          </button>
          <input
            value={pageInput}
            onChange={(event) => setPageInput(event.target.value.replace(/[^\d]/g, ""))}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                const value = Number(pageInput);
                if (Number.isFinite(value) && value > 0) goToPage(value);
                else setPageInput(String(page));
                (event.target as HTMLInputElement).blur();
              }
            }}
            onBlur={() => {
              const value = Number(pageInput);
              if (Number.isFinite(value) && value > 0) goToPage(value);
              setPageInput(String(page));
            }}
            aria-label="当前页码"
            inputMode="numeric"
            className="h-6 w-10 rounded border border-border/70 bg-background/80 text-center text-[11px] tabular-nums outline-none focus:border-emerald-300"
          />
          <span className="px-0.5 text-[11px] tabular-nums text-muted-foreground">
            / {numPages || "–"}
          </span>
          <button
            type="button"
            onClick={nextPage}
            disabled={page >= numPages || loading || !numPages}
            aria-label="下一页"
            title="下一页"
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
          >
            <ChevronRight className="size-3.5" />
          </button>
        </div>

        <div className="flex items-center gap-1 rounded-md border border-border/80 bg-card/70 px-1 py-0.5">
          <button
            type="button"
            onClick={() => zoomBy(-ZOOM_STEP)}
            disabled={loading || !pdfDoc}
            aria-label="缩小"
            title="缩小"
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-35"
          >
            <Minus className="size-3.5" />
          </button>
          <span className="w-11 text-center text-[11px] tabular-nums text-muted-foreground">
            {Math.round(effectiveScale * 100)}%
          </span>
          <button
            type="button"
            onClick={() => zoomBy(ZOOM_STEP)}
            disabled={loading || !pdfDoc}
            aria-label="放大"
            title="放大"
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-35"
          >
            <Plus className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setFitWidth(true)}
            title="适应宽度"
            className={cn(
              "inline-flex h-6 cursor-pointer items-center rounded px-1.5 text-[10px] font-medium transition-colors",
              fitWidth
                ? "bg-sky-100 text-sky-800"
                : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            适宽
          </button>
        </div>

        <div className="ml-auto flex items-center gap-1.5">
          {variant === "translated" ? (
            <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700">
              版式译文
            </span>
          ) : (
            <span className="rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[10px] font-medium text-sky-700">
              原文
            </span>
          )}
          <a
            href={`/api/books/${bookId}/pdf?variant=${variant}`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-6 items-center rounded border border-border/80 bg-card/70 px-2 text-[10px] font-medium text-muted-foreground transition-colors hover:border-ring/60 hover:text-foreground"
          >
            新窗口打开
          </a>
        </div>
      </div>

      {pdfBuildError && hasTranslated ? (
        <div className="flex shrink-0 items-start gap-1.5 border-b border-amber-200/70 bg-amber-50/70 px-3 py-1.5 text-[11px] text-amber-800">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 break-words">
            最近一次重建译文 PDF 失败（当前显示的是上一次成功版本或原文）：{pdfBuildError}
          </span>
        </div>
      ) : null}
      {!hasTranslated && pdfBuildError ? (
        <div className="flex shrink-0 items-start gap-1.5 border-b border-amber-200/70 bg-amber-50/70 px-3 py-1.5 text-[11px] text-amber-800">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 break-words">译文 PDF 生成失败：{pdfBuildError}</span>
        </div>
      ) : null}

      <div
        ref={scrollRef}
        className={cn(
          "vfs-scroll relative min-h-0 flex-1 overflow-auto bg-muted/20",
          fullscreen ? "p-4" : "p-3",
        )}
        aria-label={title ? `${title} PDF 阅读器` : "PDF 阅读器"}
      >
        <div ref={stageRef} className="flex min-h-full min-w-full justify-center">
          {loading ? (
            <div className="flex min-h-[320px] flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-5 animate-spin text-emerald-500" />
              正在加载 PDF…
            </div>
          ) : error ? (
            <div className="flex min-h-[320px] max-w-md flex-col items-center justify-center gap-3 px-4 text-center">
              <AlertCircle className="size-7 text-red-400" />
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">无法打开 PDF</p>
                <p className="text-xs leading-relaxed text-muted-foreground">{error}</p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setReloadKey((key) => key + 1)}
                  className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-border/80 bg-card px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted"
                >
                  <RefreshCw className="size-3" />
                  重试
                </button>
                {variant === "translated" ? (
                  <button
                    type="button"
                    onClick={() => switchVariant("original")}
                    className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-sky-200 bg-sky-50 px-2.5 text-[11px] font-medium text-sky-700 transition-colors hover:bg-sky-100"
                  >
                    <FileText className="size-3" />
                    查看原文 PDF
                  </button>
                ) : null}
              </div>
            </div>
          ) : (
            <div className="relative inline-block">
              <canvas
                ref={canvasRef}
                className="block max-w-none rounded-md border border-border/70 bg-white shadow-sm"
              />
              {rendering ? (
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-white/40">
                  <Loader2 className="size-5 animate-spin text-emerald-500" />
                </div>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

export default PdfReader;
