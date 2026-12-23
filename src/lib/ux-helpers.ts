/**
 * Pure, deterministic helpers for the web UI:
 * - upload speed / ETA smoothing
 * - TOC search matching
 * - separate text / image progress summaries
 *
 * Kept free of React / DOM / timer APIs so they can be unit-tested with
 * `node --test` and reused by both desktop and mobile views.
 */

/* ------------------------------------------------------------------ */
/* Byte / upload formatting                                            */
/* ------------------------------------------------------------------ */

export function formatBytes(n?: number | null): string {
  if (n == null || !Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(
    units.length - 1,
    Math.floor(Math.log(n) / Math.log(1024)),
  );
  return `${(n / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export const UPLOAD_SPEED_WINDOW_MS = 3000;
const MIN_UPLOAD_SPEED_WINDOW_MS = 250;

export interface UploadSample {
  at: number;
  loaded: number;
  total: number;
}

export interface UploadMeterSnapshot {
  loaded: number;
  total: number;
  percent: number;
  /** Smoothed transfer speed in bytes per second, or null while warming up. */
  bytesPerSecond: number | null;
  /** Estimated seconds remaining, or null when unknown / already complete. */
  etaSeconds: number | null;
}

export interface UploadMeter {
  update(loaded: number, total: number, at?: number): UploadMeterSnapshot;
  reset(): void;
  snapshot(): UploadMeterSnapshot;
}

export function computeUploadPercent(loaded: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  if (!Number.isFinite(loaded) || loaded <= 0) return 0;
  if (loaded >= total) return 100;
  return Math.max(0, Math.min(99, Math.floor((loaded / total) * 100)));
}

/**
 * Compute smoothed upload metrics over a sliding time window. The caller
 * supplies samples with timestamps, which keeps this function deterministic
 * and lets the UI stay completely event-driven (no polling intervals).
 */
export function computeUploadMetrics(
  samples: readonly UploadSample[],
  windowMs = UPLOAD_SPEED_WINDOW_MS,
): UploadMeterSnapshot | null {
  if (!samples.length) return null;
  const span = Math.max(MIN_UPLOAD_SPEED_WINDOW_MS, windowMs);
  const last = samples[samples.length - 1];
  const cutoff = last.at - span;
  let baseline = samples[0];
  for (let i = samples.length - 2; i >= 0; i -= 1) {
    if (samples[i].at <= cutoff) {
      baseline = samples[i];
      break;
    }
  }
  const dt = last.at - baseline.at;
  const dBytes = last.loaded - baseline.loaded;
  const bytesPerSecond =
    dt > 0 && dBytes > 0 ? (dBytes / dt) * 1000 : null;
  const remaining = last.total > 0 ? Math.max(0, last.total - last.loaded) : null;
  const etaSeconds =
    bytesPerSecond != null && remaining != null
      ? remaining <= 0
        ? 0
        : remaining / bytesPerSecond
      : null;
  return {
    loaded: last.loaded,
    total: last.total,
    percent: computeUploadPercent(last.loaded, last.total),
    bytesPerSecond,
    etaSeconds,
  };
}

export function createUploadMeter(
  options: { windowMs?: number; now?: () => number } = {},
): UploadMeter {
  const windowMs = Math.max(
    MIN_UPLOAD_SPEED_WINDOW_MS,
    options.windowMs ?? UPLOAD_SPEED_WINDOW_MS,
  );
  const now = options.now ?? (() => Date.now());
  let samples: UploadSample[] = [];
  let current: UploadMeterSnapshot = {
    loaded: 0,
    total: 0,
    percent: 0,
    bytesPerSecond: null,
    etaSeconds: null,
  };

  return {
    update(loaded, total, at = now()) {
      const safeTotal = Number.isFinite(total) && total > 0 ? total : 0;
      const safeLoaded = Number.isFinite(loaded)
        ? Math.max(0, safeTotal > 0 ? Math.min(loaded, safeTotal) : loaded)
        : 0;
      const atValue = Number.isFinite(at) ? at : now();
      const last = samples[samples.length - 1];
      if (last && atValue <= last.at) {
        // Multiple progress events can share a millisecond; merge them so the
        // speed delta never sees a zero / negative time span.
        last.loaded = safeLoaded;
        last.total = safeTotal;
      } else {
        samples.push({ at: atValue, loaded: safeLoaded, total: safeTotal });
      }
      // Drop stale samples while keeping one baseline just before the window.
      const latestAt = samples[samples.length - 1].at;
      const cutoff = latestAt - windowMs;
      while (samples.length > 2 && samples[1].at <= cutoff) {
        samples.shift();
      }
      current = computeUploadMetrics(samples, windowMs) ?? current;
      return current;
    },
    reset() {
      samples = [];
      current = {
        loaded: 0,
        total: 0,
        percent: 0,
        bytesPerSecond: null,
        etaSeconds: null,
      };
    },
    snapshot() {
      return current;
    },
  };
}

export function formatUploadSpeed(
  bytesPerSecond: number | null | undefined,
): string {
  if (
    bytesPerSecond == null ||
    !Number.isFinite(bytesPerSecond) ||
    bytesPerSecond <= 0
  ) {
    return "";
  }
  return `${formatBytes(Math.max(1, Math.round(bytesPerSecond)))}/s`;
}

export function formatEta(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "";
  const totalSeconds = Math.max(0, Math.round(seconds));
  if (totalSeconds < 1) return "不到 1 秒";
  if (totalSeconds < 60) return `约 ${totalSeconds} 秒`;
  const minutes = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  if (minutes < 60) {
    return secs > 0 ? `约 ${minutes} 分 ${secs} 秒` : `约 ${minutes} 分钟`;
  }
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return mins > 0 ? `约 ${hours} 小时 ${mins} 分` : `约 ${hours} 小时`;
}

/* ------------------------------------------------------------------ */
/* TOC search / filter                                                 */
/* ------------------------------------------------------------------ */

export interface TocSearchableChapter {
  title?: string | null;
  sourceTitle?: string | null;
  index?: number | string | null;
}

export function normalizeTocQuery(query: string | null | undefined): string {
  return String(query ?? "")
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

export function matchesTocQuery(
  chapter: TocSearchableChapter,
  query: string,
): boolean {
  const needle = normalizeTocQuery(query);
  if (!needle) return true;
  const parts = [chapter.title, chapter.sourceTitle];
  if (chapter.index != null) parts.push(String(chapter.index));
  const haystack = parts
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" ")
    .normalize("NFKC")
    .toLowerCase();
  return needle.split(" ").every((token) => haystack.includes(token));
}

export function filterTocChapters<T extends TocSearchableChapter>(
  chapters: readonly T[],
  query: string,
): T[] {
  const needle = normalizeTocQuery(query);
  if (!needle) return [...chapters];
  return chapters.filter((chapter) => matchesTocQuery(chapter, needle));
}

/* ------------------------------------------------------------------ */
/* Text vs image translation progress                                  */
/* ------------------------------------------------------------------ */

export interface BookProgressInput {
  status?: string | null;
  translatedDocuments?: number | null;
  totalDocuments?: number | null;
  chapters?: readonly { status?: string | null }[] | null;
  sourceType?: string | null;
  imageCount?: number | null;
  imagesTranslated?: number | null;
  imagesSkipped?: number | null;
}

export interface TextProgressSummary {
  translated: number;
  total: number;
  percent: number;
  label: string;
}

export interface ImageProgressSummary {
  total: number;
  translated: number;
  skipped: number;
  done: number;
  pending: number;
  percent: number | null;
  /** Null when the book has no extracted images (e.g. plain text or PDF). */
  label: string | null;
}

function toCount(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

export function summarizeTextProgress(
  book: BookProgressInput,
): TextProgressSummary {
  const chapterCount = Array.isArray(book.chapters) ? book.chapters.length : 0;
  const total = toCount(book.totalDocuments) || chapterCount;
  let translated = toCount(book.translatedDocuments);
  if (translated === 0 && total > 0) {
    const doneChapters = Array.isArray(book.chapters)
      ? book.chapters.filter((chapter) => chapter?.status === "done").length
      : 0;
    translated = doneChapters > 0 ? doneChapters : 0;
    if (translated === 0 && book.status === "done") translated = total;
  }
  translated = Math.min(total, translated);
  const percent =
    total > 0
      ? Math.round((translated / total) * 100)
      : translated > 0
        ? 100
        : 0;
  const unit = book.sourceType === "pdf" ? "页" : "章";
  return {
    translated,
    total,
    percent,
    label:
      total > 0
        ? `正文 ${translated}/${total} ${unit}`
        : `正文 ${translated} ${unit}`,
  };
}

export function summarizeImageProgress(
  book: BookProgressInput,
): ImageProgressSummary {
  const total = toCount(book.imageCount);
  const translated = Math.min(total, toCount(book.imagesTranslated));
  const skipped = Math.min(
    Math.max(0, total - translated),
    toCount(book.imagesSkipped),
  );
  const done = Math.min(total, translated + skipped);
  const pending = Math.max(0, total - done);
  const percent = total > 0 ? Math.round((done / total) * 100) : null;
  return {
    total,
    translated,
    skipped,
    done,
    pending,
    percent,
    label: total > 0 ? `插图 ${done}/${total}` : null,
  };
}
